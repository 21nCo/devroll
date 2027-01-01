import type { IncomingMessage } from "node:http";
import {
  DaemonHttpError,
  decodeUtf8,
  invalidRequest,
  mediaType,
  notFound,
  payloadTooLarge,
  readBody,
  sendBytes,
  sendEmpty,
  sendJson,
  type LocalRouteContext,
  type RouteMatch,
} from "@devroll/local-daemon";
import {
  acknowledgeRequestSchema,
  announcementRequestSchema,
  barAgentRequestSchema,
  daemonEndpoints,
  FEEDBACK_MULTIPART_PARTS,
  handledInBar,
  feedbackDraftSchema,
  feedbackListQuerySchema,
  isSafeId,
  markDeliveredRequestSchema,
  MAX_ATTACHMENT_BYTES,
  parseMessage,
  parseMessageJson,
  registerOriginsRequestSchema,
  replyRequestSchema,
  SCHEMA_VERSION,
  slotReportSchema,
  statusRequestSchema,
  batchSizeRequestSchema,
  type AcknowledgeResponse,
  type AnnouncementResponse,
  type DaemonEndpointName,
  type DaemonErrorCode,
  type DaemonInfo,
  type DaemonStatus,
  type DeleteAllFeedbackResponse,
  type Feedback,
  type FeedbackListResponse,
  type MarkDeliveredResponse,
  type RegisterOriginsResponse,
  type SlotListResponse,
  type SlotReport,
} from "@iterbar/core";
import type { FeedbackFiles, FeedbackStore } from "../store/index.js";
import type { UpdateAnnouncement } from "./announcement.js";
import { controlHandlers, LISTED_CONTROL_RUNS, type ControlPages, type ControlRunLog } from "./controls.js";
import type { EventHub } from "./events.js";
import { readJson } from "./http.js";

/** Largest `POST /feedback` body: both attachments at their cap plus room for the draft and multipart framing. */
export const MAX_FEEDBACK_BODY_BYTES = 2 * MAX_ATTACHMENT_BYTES + 1024 * 1024;

/** Most pages whose slot reports are kept; the least recently reported page is dropped first. */
export const MAX_SLOT_PAGES = 256;

/** The latest slot report of each page URL, most recently reported last. */
export class SlotRegistry {
  readonly #pages = new Map<string, SlotReport>();

  /**
   * Keeps `report` as its page's current state unless the page already has a report with a later `reportedAt`
   * (one that arrived first despite being made later). Of two reports with the same `reportedAt`, the one that
   * arrives last is kept. Returns whether the report was kept.
   */
  report(report: SlotReport): boolean {
    const current = this.#pages.get(report.pageUrl);
    if (current && Date.parse(current.reportedAt) > Date.parse(report.reportedAt)) return false;
    this.#pages.delete(report.pageUrl);
    this.#pages.set(report.pageUrl, report);
    for (const pageUrl of this.#pages.keys()) {
      if (this.#pages.size <= MAX_SLOT_PAGES) break;
      this.#pages.delete(pageUrl);
    }
    return true;
  }

  list(): SlotReport[] {
    return [...this.#pages.values()];
  }
}

/**
 * Runs operations one at a time per key. Only the daemon changes a feedback item's status, so a status read and
 * write run under one key cannot be interleaved with another status change of the same item.
 */
export class KeyedSerializer {
  readonly #tails = new Map<string, Promise<unknown>>();

  /** Returns this operation's own result and lets the next operation run even if this one fails. */
  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.catch(() => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return result;
  }
}

/** Everything a route handler works with. */
export interface RouteContext extends LocalRouteContext<DaemonInfo> {
  readonly store: FeedbackStore;
  readonly slots: SlotRegistry;
  readonly events: EventHub;
  /** Serializes status changes per feedback id. */
  readonly statusChanges: KeyedSerializer;
  /** The dev pages with controls, connected on `/events`. */
  readonly controls: ControlPages;
  readonly controlRuns: ControlRunLog;
  /** The current update announcement, held in memory only. */
  readonly announcement: UpdateAnnouncement;
  /** Told the ids of deleted items, so what the built-in agent keeps for them goes too. Absent without that agent. */
  readonly onDeleted?: (feedbackIds: readonly string[]) => Promise<void>;
}

/** The answer to an agent that tries to claim an item the bar's own agent has. */
const HANDLED_IN_BAR = "The user handed this item to the agent in the bar. Leave it alone: change no code for it, set no status and add no reply.";

type RouteHandler = (context: RouteContext) => Promise<void>;

/** A slot state without its variant descriptions. */
function withoutDescriptions(slot: SlotReport["slots"][number]): SlotReport["slots"][number] {
  const { slot: name, variants, defaultVariant, activeVariant, mounts } = slot;
  return { slot: name, variants, defaultVariant, activeVariant, mounts };
}

interface CompiledRoute {
  readonly name: DaemonEndpointName;
  readonly method: string;
  readonly pattern: RegExp;
  readonly params: readonly string[];
}

const routes: readonly CompiledRoute[] = Object.entries(daemonEndpoints).map(([name, endpoint]) => {
  const params: string[] = [];
  const source = endpoint.path.replace(/:([A-Za-z]+)/g, (_, param: string) => {
    params.push(param);
    return "([^/]+)";
  });
  return { name: name as DaemonEndpointName, method: endpoint.method, pattern: new RegExp(`^${source}$`), params };
});

/**
 * Finds the endpoint for a method and path. Every path parameter must be a safe id: anything else names no
 * resource, so it is `not_found`, never another route.
 */
export function matchRoute(method: string, pathname: string, agent: boolean): RouteMatch<DaemonEndpointName> {
  const allow: string[] = [];
  for (const route of routes) {
    if (!agent && route.name === "setBarAgent") continue;
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const values = match.slice(1);
    if (!values.every((value) => value !== undefined && isSafeId(value))) return { kind: "not_found" };
    if (route.method !== method) {
      allow.push(route.method);
      continue;
    }
    return { kind: "found", name: route.name, params: Object.fromEntries(route.params.map((param, index) => [param, values[index] ?? ""])) };
  }
  return allow.length ? { kind: "method_not_allowed", allow } : { kind: "not_found" };
}

/** Reads a parameter from the matched route, treating an absent value as a missing resource. */
function param(context: RouteContext, name: string): string {
  const value = context.params[name];
  if (value === undefined) throw notFound();
  return value;
}

const PART_NAMES: ReadonlySet<string> = new Set(Object.values(FEEDBACK_MULTIPART_PARTS));

/** The single value of a multipart part, or `null` when it was not sent. */
function singlePart(form: FormData, name: string): FormDataEntryValue | null {
  const values = form.getAll(name);
  if (values.length > 1) throw invalidRequest(`The ${name} part was sent more than once`);
  return values[0] ?? null;
}

/** An attachment file part's bytes, refused with `payload_too_large` above the cap before being copied. */
async function filePart(form: FormData, name: string): Promise<Uint8Array | null> {
  const value = singlePart(form, name);
  if (value === null) return null;
  if (typeof value === "string") throw invalidRequest(`The ${name} part must be a file`);
  if (value.size > MAX_ATTACHMENT_BYTES) {
    throw payloadTooLarge(`The ${name} attachment is ${value.size} bytes; the limit is ${MAX_ATTACHMENT_BYTES}`);
  }
  return new Uint8Array(await value.arrayBuffer());
}

/** Reads the multipart `POST /feedback` body: the `feedback` draft and the optional attachment files. */
async function readFeedbackForm(request: IncomingMessage) {
  if (mediaType(request) !== "multipart/form-data") {
    throw invalidRequest("The request body must be multipart/form-data", 415);
  }
  const body = await readBody(request, MAX_FEEDBACK_BODY_BYTES);
  let form: FormData;
  try {
    // A view of the same bytes; Node never backs a Buffer with a SharedArrayBuffer.
    const bytes = new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength);
    form = await new Response(bytes, { headers: { "content-type": request.headers["content-type"] ?? "" } }).formData();
  } catch {
    throw invalidRequest("The multipart body is malformed");
  }
  for (const name of new Set(form.keys())) {
    if (!PART_NAMES.has(name)) throw invalidRequest(`Unknown multipart part ${JSON.stringify(name.slice(0, 64))}`);
  }
  const feedbackPart = singlePart(form, FEEDBACK_MULTIPART_PARTS.feedback);
  if (feedbackPart === null) throw invalidRequest("The feedback part is required");
  const text = typeof feedbackPart === "string"
    ? feedbackPart
    : decodeUtf8(new Uint8Array(await feedbackPart.arrayBuffer()), "feedback");
  const draft = parseMessageJson(feedbackDraftSchema, text, "feedback");
  const files: FeedbackFiles = {
    screenshot: await filePart(form, FEEDBACK_MULTIPART_PARTS.screenshot),
    evidence: await filePart(form, FEEDBACK_MULTIPART_PARTS.evidence),
  };
  return { draft, files };
}

/** The `GET /feedback` filters; a filter given more than once is refused rather than guessed. */
function listQuery(url: URL) {
  const query: Record<string, string> = {};
  for (const name of ["status", "kind", "since", "batchId"] as const) {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) throw invalidRequest(`The ${name} filter was given more than once`);
    if (values[0] !== undefined) query[name] = values[0];
  }
  return parseMessage(feedbackListQuerySchema, query, "feedback list query");
}

function publishFeedbackUpdated(context: RouteContext): (feedback: Feedback) => void {
  return (feedback) => context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback });
}

const handlers: Readonly<Record<DaemonEndpointName, RouteHandler>> = {
  async registerOrigins(context) {
    const { origins } = await readJson(context.request, registerOriginsRequestSchema, "origins request");
    const body: RegisterOriginsResponse = { schemaVersion: SCHEMA_VERSION, origins: context.origins.add(origins) };
    sendJson(context.response, 200, body, context.headers);
  },

  async createFeedback(context) {
    const { draft, files } = await readFeedbackForm(context.request);
    // Announced once per item: a resend of the same draft attempt is answered with it, but not announced again.
    const feedback = await context.store.create(draft, files, {
      announce: (created) => context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.created", feedback: created }),
    });
    sendJson(context.response, 201, feedback, context.headers);
  },

  async listFeedback(context) {
    const query = listQuery(context.url);
    const items = await context.store.list(query);
    // Control runs are listed with the feedback; a filtered listing is a lookup of items only.
    const controlRuns = Object.keys(query).length === 0 ? await context.controlRuns.list(LISTED_CONTROL_RUNS) : undefined;
    const body: FeedbackListResponse = { schemaVersion: SCHEMA_VERSION, items, ...(controlRuns ? { controlRuns } : {}) };
    sendJson(context.response, 200, body, context.headers);
  },

  async getFeedback(context) {
    sendJson(context.response, 200, await context.store.get(param(context, "feedbackId")), context.headers);
  },

  async getAttachment(context) {
    const { attachment, data } = await context.store.readAttachment(param(context, "feedbackId"), param(context, "attachmentId"));
    sendBytes(context.response, attachment.mediaType, data, context.headers);
  },

  async reply(context) {
    const { author, text } = await readJson(context.request, replyRequestSchema, "reply request");
    const feedback = await context.store.reply(param(context, "feedbackId"), { author, text });
    context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback });
    sendJson(context.response, 200, feedback, context.headers);
  },

  /** Changes one item's status in sequence and emits an event only when the status actually changes. */
  async setStatus(context) {
    const { status, expectedStatus, keepDelivery } = await readJson(context.request, statusRequestSchema, "status request");
    const feedbackId = param(context, "feedbackId");
    // The prior status is read under the same serialized section as the write, and compared by value: a
    // timestamp is no revision (two writes can share one), and a reply in between does not change the status.
    const { feedback, changed } = await context.statusChanges.run(feedbackId, async () => {
      const before = await context.store.get(feedbackId);
      // Only an agent that waits on feedback sets `working` here: the bar's own agent is moved by the daemon itself.
      if (status === "working" && handledInBar(before)) {
        throw new DaemonHttpError<DaemonErrorCode>(409, "status_changed", HANDLED_IN_BAR);
      }
      const after = await context.store.setStatus(feedbackId, status, expectedStatus, { keepDelivery });
      return { feedback: after, changed: after.status !== before.status };
    });
    // Setting the current status changes nothing, so it is not an update.
    if (changed) context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback });
    sendJson(context.response, 200, feedback, context.headers);
  },

  /**
   * Hands an item to the bar's own agent or takes it back, in sequence with its status changes, so an agent's claim
   * and the user's "Ask agent" cannot both win.
   */
  async setBarAgent(context) {
    const { on } = await readJson(context.request, barAgentRequestSchema, "bar agent request");
    const feedbackId = param(context, "feedbackId");
    const { feedback, changed } = await context.statusChanges.run(feedbackId, async () => {
      const before = await context.store.get(feedbackId);
      if (on && before.status === "working" && !handledInBar(before)) {
        throw new DaemonHttpError<DaemonErrorCode>(409, "status_changed", "Another agent is working on this item, so it was not handed to the agent in the bar");
      }
      if (!on && before.status === "working" && handledInBar(before)) {
        throw new DaemonHttpError<DaemonErrorCode>(409, "status_changed", "The agent in the bar is working on this item. Stop it first.");
      }
      const after = await context.store.setBarAgent(feedbackId, on);
      return { feedback: after, changed: handledInBar(after) !== handledInBar(before) };
    });
    if (changed) context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.updated", feedback });
    sendJson(context.response, 200, feedback, context.headers);
  },

  /** Records a batch's size on its stored comments and announces each comment it changed. */
  async setBatchSize(context) {
    const { size } = await readJson(context.request, batchSizeRequestSchema, "batch size request");
    // Each comment is announced as it is rewritten: one changed before a later write fails is announced too.
    const changed = await context.store.setBatchSize(param(context, "batchId"), size, {
      announce: publishFeedbackUpdated(context),
    });
    sendJson(context.response, 200, changed, context.headers);
  },

  async deleteFeedback(context) {
    const feedbackId = param(context, "feedbackId");
    await context.store.delete(feedbackId);
    context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.deleted", feedbackId });
    await context.onDeleted?.([feedbackId]);
    sendEmpty(context.response, 204, context.headers);
  },

  /** Reports the outcome of a bulk delete and emits an event for each item removed, even on partial failure. */
  async deleteAllFeedback(context) {
    const { deleted, failed, leftover } = await context.store.deleteAll();
    // Every delete that happened is announced, even when another item could not be deleted.
    for (const feedbackId of deleted) context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "feedback.deleted", feedbackId });
    if (deleted.length > 0) await context.onDeleted?.(deleted);
    const body: DeleteAllFeedbackResponse = {
      schemaVersion: SCHEMA_VERSION, deleted: deleted.length, failed: failed.length, leftover: leftover.length,
    };
    sendJson(context.response, 200, body, context.headers);
  },

  async getInfo(context) {
    const body: DaemonStatus = {
      schemaVersion: SCHEMA_VERSION,
      pid: context.info.pid,
      startedAt: context.info.startedAt,
      projectRoot: context.info.projectRoot,
      feedbackDirectory: context.store.paths.feedbackDirectory,
      ...(context.url.searchParams.get("features") === "1" && context.info.features !== undefined
        ? { features: context.info.features } : {}),
    };
    sendJson(context.response, 200, body, context.headers);
  },

  async shutdown(context) {
    // A daemon still starting (its daemon.json just published) says so, rather than accepting a stop it can't make.
    if (!context.ready()) throw new DaemonHttpError<DaemonErrorCode>(503, "internal", "The daemon is still starting; try again");
    sendEmpty(context.response, 202, context.headers);
    // After the answer is on its way: the shutdown waits for in-flight requests, this one included.
    context.response.once("finish", () => context.shutdown());
  },

  /** Stores and publishes only current slot reports, without their page-local descriptions. */
  async reportSlots(context) {
    // Descriptions are for the page's own Variants popover; the daemon keeps each page's slots and variants without them,
    // so every kept report (and its event) stays small.
    const sent = await readJson(context.request, slotReportSchema, "slot report");
    const report: SlotReport = { ...sent, slots: sent.slots.map(withoutDescriptions) };
    // A report superseded by a later one is acknowledged but neither kept nor pushed as the page's state.
    if (context.slots.report(report)) {
      context.events.publish({ schemaVersion: SCHEMA_VERSION, type: "slots.reported", report });
    }
    sendEmpty(context.response, 204, context.headers);
  },

  /** Sends the current snapshot synchronously and reports write failures through the route promise. */
  listSlots(context) {
    try {
      const body: SlotListResponse = { schemaVersion: SCHEMA_VERSION, pages: context.slots.list() };
      sendJson(context.response, 200, body, context.headers);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  },

  ...controlHandlers,

  /** Sets, replaces or clears the update announcement; announcements are not feedback, so the store is never touched. */
  async announceUpdate(context) {
    const request = await readJson(context.request, announcementRequestSchema, "announcement request");
    if (request.clear) context.announcement.clear();
    // The schema requires a note unless the request clears.
    else context.announcement.announce(request.note ?? "", request.etaSeconds);
    const body: AnnouncementResponse = { schemaVersion: SCHEMA_VERSION, announcement: context.announcement.current() };
    sendJson(context.response, 200, body, context.headers);
  },

  getAnnouncement(context) {
    try {
      const body: AnnouncementResponse = { schemaVersion: SCHEMA_VERSION, announcement: context.announcement.current() };
      sendJson(context.response, 200, body, context.headers);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  },

  /** Marks events as received by an agent and publishes `feedback.updated` for each changed item. */
  async markDelivered(context) {
    const { events, deliveredTo } = await readJson(context.request, markDeliveredRequestSchema, "mark delivered request");
    const marked = await context.store.markDelivered(events, deliveredTo, {
      announce: publishFeedbackUpdated(context),
    });
    const body: MarkDeliveredResponse = { schemaVersion: SCHEMA_VERSION, events: marked };
    sendJson(context.response, 200, body, context.headers);
  },

  /** Marks events as acknowledged for all agents and publishes `feedback.updated` for each changed item. */
  async acknowledge(context) {
    const { events } = await readJson(context.request, acknowledgeRequestSchema, "acknowledge request");
    const marked = await context.store.acknowledge(events, {
      announce: publishFeedbackUpdated(context),
    });
    const body: AcknowledgeResponse = { schemaVersion: SCHEMA_VERSION, events: marked };
    sendJson(context.response, 200, body, context.headers);
  },

  /** Rejects a plain HTTP request so the dispatcher sends the required upgrade response. */
  events() {
    return Promise.reject(new DaemonHttpError<DaemonErrorCode>(426, "invalid_request", "GET /events must be a WebSocket upgrade", { upgrade: "websocket" }));
  },
};

export function handleRoute(name: DaemonEndpointName, context: RouteContext): Promise<void> {
  return handlers[name](context);
}
