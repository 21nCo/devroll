import { z } from "zod";
import { legacyUpgrade, parseMessage, upgradeMessage, withLegacyUpgrade } from "./errors.js";
import {
  eventDeliverySchema,
  eventKeySchema,
  feedbackEventKey,
  feedbackKindSchema,
  feedbackSchema,
  feedbackStatusSchema,
  replyAuthorSchema,
} from "./feedback.js";
import { controlRunEntrySchema } from "./controls.js";
import { slotReportSchema } from "./registry.js";
import {
  absolutePathSchema,
  assertSafeId,
  idSchema,
  originSchema,
  pidSchema,
  schemaVersionSchema,
  timestampSchema,
  tokenSchema,
} from "./primitives.js";

/** The only interface the daemon binds to. */
export const DAEMON_HOST = "127.0.0.1";

/**
 * Request features a daemon supports beyond its schema version, listed in `daemon.json` so a client can tell before it
 * relies on one: a daemon from before a feature ignores the field (`expectedStatus`: it would set the status anyway;
 * `keepDelivery`: the new status would decide what is pending) or lacks the route (`announcement`: `POST /announcement`
 * and `GET /announcement`; `delivery`: `POST /delivery/delivered` and `POST /delivery/acknowledged`). `delivery` covers
 * only its routes: Iterbar 0.7.0 lists it without `keepDelivery`. `reopenPending`: reopening a finished item makes its
 * original event pending again, and an acknowledgement of that event can name the status the agent saw (`seenStatus`).
 */
export const DAEMON_FEATURES = Object.freeze(["expectedStatus", "controls", "announcement", "delivery", "keepDelivery", "reopenPending"] as const);

/**
 * Listed in a daemon's features, next to {@link DAEMON_FEATURES}, only while it runs the bar's own agent: its routes
 * under `/iteration` and `POST /feedback/:feedbackId/bar-agent`. A daemon without it has neither, so a bar reads this
 * from `GET /info` instead of asking for routes that are not there.
 */
export const AGENT_FEATURE = "agent";

export type DaemonFeature = (typeof DAEMON_FEATURES)[number];

const daemonFeaturesSchema = z.array(z.string().max(64)).max(64).optional();

/** Contents of `.iterbar/daemon.json`, written with mode 0600 while a daemon runs. */
export const daemonInfoSchema = z.object({
  schemaVersion: schemaVersionSchema,
  host: z.literal(DAEMON_HOST),
  port: z.number().int().min(1).max(65_535),
  token: tokenSchema,
  pid: pidSchema,
  /** Absolute project root the daemon serves; clients only reuse a daemon whose root matches theirs. */
  projectRoot: absolutePathSchema,
  startedAt: timestampSchema,
  /** {@link DAEMON_FEATURES} this daemon supports; absent from a daemon older than every feature. Unknown ones are kept. */
  features: daemonFeaturesSchema,
});

/** Contents of `.iterbar/store.lock`: the single writer that owns the store. */
export const storeLockSchema = z.object({
  schemaVersion: schemaVersionSchema,
  pid: pidSchema,
  /** When the owning process started, so a reused pid is not mistaken for the owner. */
  startedAt: timestampSchema,
});

/** HTTP endpoints served by the daemon. `:name` segments are filled by {@link daemonPath}. */
export const daemonEndpoints = Object.freeze({
  registerOrigins: { method: "POST", path: "/origins" },
  createFeedback: { method: "POST", path: "/feedback" },
  listFeedback: { method: "GET", path: "/feedback" },
  getFeedback: { method: "GET", path: "/feedback/:feedbackId" },
  getAttachment: { method: "GET", path: "/feedback/:feedbackId/attachments/:attachmentId" },
  reply: { method: "POST", path: "/feedback/:feedbackId/replies" },
  setStatus: { method: "POST", path: "/feedback/:feedbackId/status" },
  /** Hands an item to the bar's own agent, or takes it back (the bar's "Ask agent"); agents do not. */
  setBarAgent: { method: "POST", path: "/feedback/:feedbackId/bar-agent" },
  /**
   * Records a batch's size on its stored comments: the bar sends it when a Send all ends a batch with fewer comments
   * than they say, without posting another one.
   */
  setBatchSize: { method: "POST", path: "/batches/:batchId/size" },
  /** Deletes an item with its attachments; the bar's inbox offers it, agents do not. */
  deleteFeedback: { method: "DELETE", path: "/feedback/:feedbackId" },
  /** Deletes every item with its attachments (the bar's settings offer it, behind a confirmation); agents do not. */
  deleteAllFeedback: { method: "DELETE", path: "/feedback" },
  /** The daemon's process, start time and store, for the bar's settings. */
  getInfo: { method: "GET", path: "/info" },
  /** Stops the daemon (the bar's settings offer it); it answers first, then shuts down. */
  shutdown: { method: "POST", path: "/shutdown" },
  reportSlots: { method: "POST", path: "/slots" },
  listSlots: { method: "GET", path: "/slots" },
  /** The newest connected dev page's controls, groups and presets, read from the page. */
  listControls: { method: "GET", path: "/controls" },
  /** Runs a control the page declared, through the page, and stores the run. */
  runControl: { method: "POST", path: "/controls/runs" },
  /** The stored control runs, oldest first. */
  listControlRuns: { method: "GET", path: "/controls/runs" },
  /** One control's state, or every control's, read from the page. */
  getControlState: { method: "GET", path: "/controls/state" },
  /** Sets, replaces or clears the one current update announcement; held in daemon memory only, never in the store. */
  announceUpdate: { method: "POST", path: "/announcement" },
  /** The current update announcement, for a bar that connects while one is active. */
  getAnnouncement: { method: "GET", path: "/announcement" },
  /** Marks feedback events as received by an agent; keeps each event's first `deliveredAt`. */
  markDelivered: { method: "POST", path: "/delivery/delivered" },
  /** Marks feedback events as acknowledged, for all agents. */
  acknowledge: { method: "POST", path: "/delivery/acknowledged" },
  /** WebSocket upgrade for {@link daemonEventSchema} messages. */
  events: { method: "GET", path: "/events" },
} as const);

export type DaemonEndpointName = keyof typeof daemonEndpoints;

/** Multipart part names of `POST /feedback`. */
export const FEEDBACK_MULTIPART_PARTS = Object.freeze({
  feedback: "feedback",
  screenshot: "screenshot",
  evidence: "evidence",
} as const);

/**
 * Fills the `:name` segments of an endpoint path. Every value must be a safe id; anything else
 * (including `..` or `/`) throws `invalid_path_segment` rather than producing another route.
 */
export function daemonPath(endpoint: DaemonEndpointName, params: Readonly<Record<string, string>> = {}): string {
  const template: string = daemonEndpoints[endpoint].path;
  const path = template.replace(/:([A-Za-z]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) {
      throw new TypeError(`daemonPath(${endpoint}) needs the ${name} parameter`);
    }
    return assertSafeId(value, name);
  });
  return path;
}

/** `POST /origins`: the dev server origins browser requests may come from. */
export const registerOriginsRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  origins: z.array(originSchema).min(1).max(32),
});

/** Response of `POST /origins`: every origin now allowed. */
export const registerOriginsResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  origins: z.array(originSchema),
});

/** Query string of `GET /feedback`. Every filter is optional; `since` compares with `updatedAt`. */
export const feedbackListQuerySchema = z.object({
  status: feedbackStatusSchema.optional(),
  kind: feedbackKindSchema.optional(),
  since: timestampSchema.optional(),
  /** Only feedback sent in this batch from the bar's draft tray. */
  batchId: idSchema.optional(),
});

export const feedbackListResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  items: z.array(feedbackSchema),
  /** The latest control runs agents made, oldest first, on an unfiltered listing; absent from older daemons. */
  controlRuns: z.array(controlRunEntrySchema).optional(),
});

/** `POST /feedback/:feedbackId/replies`. */
export const replyRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  author: replyAuthorSchema,
  text: z.string().max(20_000).refine((text) => text.trim().length > 0, "must not be blank"),
});

/** `POST /feedback/:feedbackId/status`. */
export const statusRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  status: feedbackStatusSchema,
  /**
   * Changes the status only while the item still has this one, checked in the same write; otherwise the daemon
   * answers `409 status_changed` and changes nothing. Absent from clients that predate it.
   */
  expectedStatus: feedbackStatusSchema.optional(),
  /**
   * On an item without a `delivery` record, stores what was pending and what was acknowledged before the change in the
   * same write, so the new status does not decide it. Reopening (`done`, `resolved` or `archived` to `open`) is the
   * exception: it stores no record on such an item, so all its events are pending again, also the user replies its
   * finished status counted as acknowledged. A daemon that does not list the `keepDelivery` feature ignores the field,
   * also when it lists `delivery`.
   */
  keepDelivery: z.boolean().optional(),
});

/**
 * `POST /feedback/:feedbackId/bar-agent`: `on` hands the item to the bar's own agent, which the daemon refuses with
 * `409 status_changed` while another agent works on it (`working`, not handed over); `on: false` takes it back.
 * Answered with the item.
 */
export const barAgentRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  on: z.boolean(),
});

/** Bar -> daemon: how many comments a batch holds, now that it is all sent. Answered with the comments it changed. */
export const batchSizeRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  size: z.number().int().positive().max(1000),
});

/** Most events one delivery or acknowledgement request marks; a client with more sends several. */
export const MAX_DELIVERY_EVENTS = 1000;

const eventRefFields = { feedbackId: idSchema, key: eventKeySchema };

/** A `feedback:<id>` key names its own item, so it must match `feedbackId`; a `reply:<id>` key does not name its item. */
function checkEventRef(event: { feedbackId: string; key: string }, context: z.RefinementCtx): void {
  if (event.key.startsWith("feedback:") && event.key !== feedbackEventKey(event.feedbackId)) {
    context.addIssue({ code: "custom", path: ["key"], message: "must name the item feedbackId names" });
  }
}

/** One event to mark: the item it belongs to and its key. */
export const eventRefSchema = z.object(eventRefFields).superRefine(checkEventRef);

/** One event to acknowledge. Part of {@link acknowledgeRequestSchema}, not a message of its own. */
const acknowledgeEventSchema = z.object({
  ...eventRefFields,
  /**
   * For an item's original event: the item's status when the agent saw it. While the event is pending and the item has
   * another status, it stays pending and is left out of the answer, so an acknowledgement of finished work cannot undo
   * a later reopen. A daemon that does not list the `reopenPending` feature ignores the field.
   */
  seenStatus: feedbackStatusSchema.optional(),
}).superRefine(checkEventRef);

const eventRefsSchema = z.array(eventRefSchema).min(1).max(MAX_DELIVERY_EVENTS);

/** `POST /delivery/delivered`: marks events as received by an agent. Sending it again keeps each event's first `deliveredAt`. */
export const markDeliveredRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  events: eventRefsSchema,
  /** The agent that received them; `null` when it gave no name. */
  deliveredTo: replyAuthorSchema.shape.name,
});

/**
 * `POST /delivery/acknowledged`: marks events as acknowledged, for all agents. It names each event, never a whole
 * thread, so a user reply the agent has not seen yet stays pending.
 */
export const acknowledgeRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  events: z.array(acknowledgeEventSchema).min(1).max(MAX_DELIVERY_EVENTS),
});

/**
 * Response to a request that sets `mark`: the delivery of each requested event as now stored, without those that no
 * longer exist or that `seenStatus` left pending. Every event listed must hold the mark, so an answer that lacks it never passes as success.
 */
function markedEventsResponse(mark: "deliveredAt" | "acknowledgedAt") {
  const markedEventSchema = z.object({ ...eventRefFields, delivery: eventDeliverySchema }).superRefine((event, context) => {
    checkEventRef(event, context);
    if (event.delivery[mark] === undefined) {
      context.addIssue({ code: "custom", path: ["delivery", mark], message: "is required: it is what the request marks" });
    }
  });
  return z.object({
    schemaVersion: schemaVersionSchema,
    events: z.array(markedEventSchema).max(MAX_DELIVERY_EVENTS),
  });
}

/** Response to {@link markDeliveredRequestSchema}: every event holds `deliveredAt`, and with it `deliveredTo`. */
export const markDeliveredResponseSchema = markedEventsResponse("deliveredAt");

/** Response to {@link acknowledgeRequestSchema}: every event holds `acknowledgedAt`, delivered before or not. */
export const acknowledgeResponseSchema = markedEventsResponse("acknowledgedAt");

/** Longest update announcement note, in characters. */
export const MAX_ANNOUNCEMENT_NOTE_LENGTH = 200;

/** Most seconds an update announcement may say the update takes. */
export const MAX_ANNOUNCEMENT_ETA_SECONDS = 600;

/** How long an announcement stays up past its `etaSeconds`, in seconds. */
export const ANNOUNCEMENT_GRACE_SECONDS = 30;

/** How long an announcement without `etaSeconds` stays up, in seconds. */
export const DEFAULT_ANNOUNCEMENT_SECONDS = 60;

const announcementNoteSchema = z.string()
  .max(MAX_ANNOUNCEMENT_NOTE_LENGTH)
  .refine((note) => note.trim().length > 0, "must not be blank");

const announcementEtaSchema = z.number().int().min(1).max(MAX_ANNOUNCEMENT_ETA_SECONDS);

/**
 * `POST /announcement`: an agent says an update to the preview is coming. A new announcement replaces the current one;
 * `clear: true` (sent alone) removes it. The note is plain text. Announcements are not feedback: nothing is stored.
 */
export const announcementRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  note: announcementNoteSchema.optional(),
  /** How many seconds the update should take; it stays up this long plus {@link ANNOUNCEMENT_GRACE_SECONDS}. */
  etaSeconds: announcementEtaSchema.optional(),
  clear: z.literal(true).optional(),
}).superRefine((request, context) => {
  if (request.clear) {
    if (request.note !== undefined || request.etaSeconds !== undefined) {
      context.addIssue({ code: "custom", path: ["clear"], message: "a clear request takes no note or etaSeconds" });
    }
  } else if (request.note === undefined) {
    context.addIssue({ code: "custom", path: ["note"], message: "is required unless clear is true" });
  }
});

/** The current update announcement. */
export const announcementSchema = z.object({
  note: announcementNoteSchema,
  etaSeconds: announcementEtaSchema.optional(),
  announcedAt: timestampSchema,
  /** When the daemon drops it: `etaSeconds` plus {@link ANNOUNCEMENT_GRACE_SECONDS}, or {@link DEFAULT_ANNOUNCEMENT_SECONDS}. */
  expiresAt: timestampSchema,
});

/** Response of `POST /announcement` and `GET /announcement`: the current announcement, or `null` when there is none. */
export const announcementResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  announcement: announcementSchema.nullable(),
});

/** Response of `GET /slots`: the latest report per page URL. */
export const slotListResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  pages: z.array(slotReportSchema).refine(
    (pages) => new Set(pages.map((page) => page.pageUrl)).size === pages.length,
    "page URLs must be unique",
  ),
});

/** Response of `DELETE /feedback`: how many items were deleted, and how many could not be (unreadable, a failed write). */
export const deleteAllFeedbackResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  deleted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().default(0),
  /** Deleted items whose files (attachments) could not all be removed yet; the daemon's next start removes them. */
  leftover: z.number().int().nonnegative().default(0),
});

/** Response of `GET /info`. Request `?features=1` to include the features the daemon advertises. */
export const daemonStatusSchema = z.object({
  schemaVersion: schemaVersionSchema,
  pid: pidSchema,
  startedAt: timestampSchema,
  projectRoot: absolutePathSchema,
  /** The folder that holds the feedback: deleting all data empties it. */
  feedbackDirectory: absolutePathSchema,
  features: daemonFeaturesSchema,
});

export const daemonErrorCodeSchema = z.enum([
  "unauthorized",
  "forbidden_origin",
  "not_found",
  "invalid_request",
  "unsupported_schema_version",
  "payload_too_large",
  "store_locked",
  /** A draft continued a batch whose stored record is no longer in the store (it was cleared or replaced). */
  "batch_changed",
  /** A status change made with `expectedStatus` found the item with another status, and changed nothing. */
  "status_changed",
  /** A control run or state read named a control the connected page did not declare. */
  "unknown_control",
  /** No dev page with controls is connected to the daemon (or the page disconnected before it answered). */
  "no_page",
  /** A control run's input is not one the control accepts, such as an option a select did not declare. */
  "invalid_input",
  /** The page did not answer a control request in time. */
  "control_timeout",
  "internal",
]);

/** Body of every non-2xx daemon response. */
export const daemonErrorResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  error: z.object({
    code: daemonErrorCodeSchema,
    message: z.string().max(2000),
  }),
});

/** Daemon -> client messages on the `/events` WebSocket. Clients send no application messages. */
export const daemonEventSchema = z.discriminatedUnion("type", [
  z.object({ schemaVersion: schemaVersionSchema, type: z.literal("feedback.created"), feedback: feedbackSchema }),
  z.object({ schemaVersion: schemaVersionSchema, type: z.literal("feedback.updated"), feedback: feedbackSchema }),
  z.object({ schemaVersion: schemaVersionSchema, type: z.literal("feedback.deleted"), feedbackId: idSchema }),
  z.object({ schemaVersion: schemaVersionSchema, type: z.literal("slots.reported"), report: slotReportSchema }),
  /** The current update announcement changed: set, replaced, or (`null`) cleared or expired. */
  z.object({ schemaVersion: schemaVersionSchema, type: z.literal("update.announced"), announcement: announcementSchema.nullable() }),
]);

// Version 1 input: the feedback items, slot reports and events that carry them.
withLegacyUpgrade(feedbackListResponseSchema, (input) => legacyUpgrade.message(input, {
  items: legacyUpgrade.each((item) => upgradeMessage(item, feedbackSchema)),
}));
withLegacyUpgrade(slotListResponseSchema, (input) => legacyUpgrade.message(input, {
  pages: legacyUpgrade.each((page) => upgradeMessage(page, slotReportSchema)),
}));
withLegacyUpgrade(daemonEventSchema, (input) => {
  const type = (input as { type?: unknown } | null)?.type;
  if (type === "feedback.created" || type === "feedback.updated") {
    return legacyUpgrade.message(input, { feedback: (feedback) => upgradeMessage(feedback, feedbackSchema) });
  }
  if (type === "slots.reported") return legacyUpgrade.message(input, { report: (report) => upgradeMessage(report, slotReportSchema) });
  return legacyUpgrade.message(input);
});

export type DaemonInfo = z.infer<typeof daemonInfoSchema>;
export type StoreLock = z.infer<typeof storeLockSchema>;
export type RegisterOriginsRequest = z.infer<typeof registerOriginsRequestSchema>;
export type RegisterOriginsResponse = z.infer<typeof registerOriginsResponseSchema>;
export type FeedbackListQuery = z.infer<typeof feedbackListQuerySchema>;
export type FeedbackListResponse = z.infer<typeof feedbackListResponseSchema>;
export type ReplyRequest = z.infer<typeof replyRequestSchema>;
export type StatusRequest = z.infer<typeof statusRequestSchema>;
export type BarAgentRequest = z.infer<typeof barAgentRequestSchema>;
export type BatchSizeRequest = z.infer<typeof batchSizeRequestSchema>;
export type EventRef = z.infer<typeof eventRefSchema>;
export type AcknowledgeEvent = z.infer<typeof acknowledgeEventSchema>;
export type MarkDeliveredRequest = z.infer<typeof markDeliveredRequestSchema>;
export type AcknowledgeRequest = z.infer<typeof acknowledgeRequestSchema>;
export type MarkDeliveredResponse = z.infer<typeof markDeliveredResponseSchema>;
export type AcknowledgeResponse = z.infer<typeof acknowledgeResponseSchema>;
export type AnnouncementRequest = z.infer<typeof announcementRequestSchema>;
export type Announcement = z.infer<typeof announcementSchema>;
export type AnnouncementResponse = z.infer<typeof announcementResponseSchema>;
export type SlotListResponse = z.infer<typeof slotListResponseSchema>;
export type DeleteAllFeedbackResponse = z.infer<typeof deleteAllFeedbackResponseSchema>;
export type DaemonStatus = z.infer<typeof daemonStatusSchema>;
export type DaemonErrorCode = z.infer<typeof daemonErrorCodeSchema>;
export type DaemonErrorResponse = z.infer<typeof daemonErrorResponseSchema>;
export type DaemonEvent = z.infer<typeof daemonEventSchema>;

/** WebSocket subprotocol the daemon selects for v1 event streams. */
export const WEBSOCKET_SUBPROTOCOL = "iterbar.v1";

/** Prefix of the second offered subprotocol, which carries the token (browsers cannot set headers on WebSockets). */
export const WEBSOCKET_TOKEN_PROTOCOL_PREFIX = "iterbar.token.";

/** `Authorization` header value for HTTP requests. */
export function bearerAuthorization(token: string): string {
  return `Bearer ${parseMessage(tokenSchema, token, "token")}`;
}

/** The token from an `Authorization: Bearer <token>` header, or `null` when absent or malformed. */
export function tokenFromAuthorization(header: string | null | undefined): string | null {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header ?? "");
  return match?.[1] ?? null;
}

/** Subprotocols a client offers: `new WebSocket(url, webSocketProtocols(token))`. */
export function webSocketProtocols(token: string): [string, string] {
  return [WEBSOCKET_SUBPROTOCOL, `${WEBSOCKET_TOKEN_PROTOCOL_PREFIX}${parseMessage(tokenSchema, token, "token")}`];
}

/**
 * The token from a `Sec-WebSocket-Protocol` request header, or `null` unless the header offers
 * {@link WEBSOCKET_SUBPROTOCOL} and exactly one well-formed token protocol.
 */
export function tokenFromWebSocketProtocols(header: string | null | undefined): string | null {
  const offered = (header ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!offered.includes(WEBSOCKET_SUBPROTOCOL)) return null;
  const tokens = offered
    .filter((value) => value.startsWith(WEBSOCKET_TOKEN_PROTOCOL_PREFIX))
    .map((value) => value.slice(WEBSOCKET_TOKEN_PROTOCOL_PREFIX.length));
  if (tokens.length !== 1) return null;
  const [token] = tokens;
  return token !== undefined && tokenSchema.safeParse(token).success ? token : null;
}
