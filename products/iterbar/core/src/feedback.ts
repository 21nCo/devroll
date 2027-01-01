import { z } from "zod";
import { legacyUpgrade, withLegacyUpgrade } from "./errors.js";
import { activeVariantSchema, activeVariantsSchema } from "./registry.js";
import { controlIdSchema } from "./controls.js";
import { idSchema, isSafeId, pageUrlSchema, schemaVersionSchema, sha256Schema, timestampSchema } from "./primitives.js";

/** Attribute stamped on rendered elements in dev: `data-iterbar-src="src/App.tsx:12:5"`. */
export const SOURCE_ATTRIBUTE = "data-iterbar-src";

/** Largest attachment the daemon accepts, in bytes (10 MiB). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Longest element text excerpt carried by a feedback target. */
export const MAX_TEXT_EXCERPT_LENGTH = 200;

/** Default evidence window around the moment feedback is sent. */
export const EVIDENCE_WINDOW_BEFORE_MS = 30_000;
export const EVIDENCE_WINDOW_AFTER_MS = 5_000;

export const feedbackKindSchema = z.enum(["comment", "choose_variant"]);

/**
 * `open` until an agent picks it up. `done` closes the thread: the agent made the change or nothing more is needed.
 * `resolved` is an older name for `done` that agents may still send; the bar shows both as Done. `archived` is set
 * by the user in the bar, to put a thread away; agents never set it.
 */
export const feedbackStatusSchema = z.enum(["open", "working", "needs-info", "done", "resolved", "archived"]);

/** Element bounds in CSS pixels, relative to the top-left corner of the document. */
export const boundingBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});

// Control characters and the Unicode line and paragraph separators, none of which a source path needs
// and which `.` in the `data-iterbar-src` parser does not match.
// eslint-disable-next-line no-control-regex
const PATH_FORBIDDEN_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isRepoRelativePath(value: string): boolean {
  if (value.startsWith("/") || value.includes("\\") || /^[A-Za-z]:/.test(value)) return false;
  if (PATH_FORBIDDEN_CHARACTERS.test(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Where an element was written. Line and column are 1-based; the path is relative to the project root, with
 * `/` separators and no control characters, so every valid location round-trips through `data-iterbar-src`.
 */
export const sourceLocationSchema = z.object({
  path: z.string().min(1).max(1024)
    .refine(isRepoRelativePath, "must be a project-relative path without '.' or '..' segments or control characters"),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});

/** The element a piece of feedback is about. */
export const feedbackTargetSchema = z.object({
  selector: z.string().min(1).max(2048),
  textExcerpt: z.string().max(MAX_TEXT_EXCERPT_LENGTH),
  boundingBox: boundingBoxSchema,
  sourceLocation: sourceLocationSchema.nullable(),
});

const attachmentFields = {
  id: idSchema,
  byteLength: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  sha256: sha256Schema,
};

export const screenshotAttachmentSchema = z.object({
  ...attachmentFields,
  kind: z.literal("screenshot"),
  mediaType: z.literal("image/png"),
});

export const evidenceAttachmentSchema = z.object({
  ...attachmentFields,
  kind: z.literal("evidence"),
  mediaType: z.literal("application/json"),
});

/** A stored file attached to a feedback item. The file lives under the item's `attachments/` directory. */
export const attachmentRefSchema = z.discriminatedUnion("kind", [screenshotAttachmentSchema, evidenceAttachmentSchema]);

/** The time span of runtime evidence captured around a piece of feedback. */
export const evidenceWindowSchema = z.object({
  start: timestampSchema,
  end: timestampSchema,
  eventCount: z.number().int().nonnegative(),
}).refine((window) => Date.parse(window.start) <= Date.parse(window.end), {
  path: ["end"],
  message: "end must not precede start",
});

/** Stored evidence: the window plus the attachment holding its events. */
export const evidenceRefSchema = z.object({
  window: evidenceWindowSchema,
  attachment: evidenceAttachmentSchema,
});

export const replyAuthorSchema = z.object({
  kind: z.enum(["user", "agent"]),
  name: z.string().min(1).max(100).nullable(),
});

const isNotBlank = (text: string) => text.trim().length > 0;

const nonBlankText = z.string().max(20_000).refine(isNotBlank, "must not be blank");

export const replySchema = z.object({
  id: idSchema,
  author: replyAuthorSchema,
  text: nonBlankText,
  createdAt: timestampSchema,
});

/** Whether the bar's own agent has the thread (see `barAgent` on a stored item), so other agents leave it alone. */
export function handledInBar(feedback: Pick<Feedback, "barAgent">): boolean {
  return feedback.barAgent !== undefined;
}

/** The key of the event a new feedback item is: `feedback:<id>`. */
export function feedbackEventKey(feedbackId: string): string {
  return `feedback:${feedbackId}`;
}

/** The key of the event a user reply is: `reply:<id>`. */
export function replyEventKey(replyId: string): string {
  return `reply:${replyId}`;
}

/** `feedback:<id>` or `reply:<id>`: one thing the user did that an agent has to handle. */
export const eventKeySchema = z.string().refine((key) => {
  const [, id] = /^(?:feedback|reply):(.*)$/s.exec(key) ?? [];
  return id !== undefined && isSafeId(id);
}, "must be feedback:<id> or reply:<id>");

/** What happened to one event so far. An event without `acknowledgedAt` is pending, delivered or not. */
export const eventDeliverySchema = z.object({
  /** When an agent first received the event; a later delivery keeps it. */
  deliveredAt: timestampSchema.optional(),
  /** The last agent to receive the event, `null` when it gave no name; set together with `deliveredAt`. */
  deliveredTo: replyAuthorSchema.shape.name.optional(),
  /** When an agent acknowledged the event, for all agents. It may never have been marked delivered. */
  acknowledgedAt: timestampSchema.optional(),
}).superRefine((delivery, context) => {
  if ((delivery.deliveredAt === undefined) !== (delivery.deliveredTo === undefined)) {
    const missing = delivery.deliveredAt === undefined ? "deliveredAt" : "deliveredTo";
    context.addIssue({ code: "custom", path: [missing], message: "deliveredAt and deliveredTo must be set together" });
  }
});

const deliveryRecordSchema = z.record(eventKeySchema, eventDeliverySchema);

/** Most actions a {@link devStateSchema dev-state snapshot} keeps: the page's latest runs. */
export const DEV_STATE_ACTION_LIMIT = 20;

/** Most controls a dev-state snapshot lists, as many as a page may register. */
export const DEV_STATE_CONTROL_LIMIT = 256;

/** The control kinds a dev-state snapshot carries; a page's control of any other kind is left out of it. */
export const devStateControlKindSchema = z.enum(["action", "select", "toggle", "value", "time", "number", "date"]);

/** One control in a dev-state snapshot: its id, kind and JSON state, never its handler. */
export const devStateControlSchema = z.object({
  id: controlIdSchema,
  kind: devStateControlKindSchema,
  state: z.json(),
});

/** One control run in a dev-state snapshot: the control, the input it ran with, when, and who ran it. */
export const devStateActionSchema = z.object({
  id: controlIdSchema,
  input: z.json().optional(),
  at: timestampSchema,
  /** `owner` for a run from the page or its Dev sheet, `agent` for one an agent asked for through the daemon. */
  by: z.enum(["owner", "agent"]),
});

/** The page's dev clock when the snapshot was taken: the dev time, its offset from the real time (ms), and whether it is frozen. */
export const devStateClockSchema = z.object({
  now: timestampSchema,
  offset: z.number(),
  frozen: z.boolean(),
});

/**
 * The page's dev controls when a comment was made: every control's state and the latest successful runs (and time
 * runs, which move the clock even when their handler fails), in the order they started, so an agent can replay them
 * with `run_control` in order on a freshly loaded page and reach the same state. Holds states and inputs only,
 * never handler code or page data.
 */
export const devStateSchema = z.object({
  controls: z.array(devStateControlSchema).max(DEV_STATE_CONTROL_LIMIT),
  actions: z.array(devStateActionSchema).max(DEV_STATE_ACTION_LIMIT),
  clock: devStateClockSchema.optional(),
});

const screenshotUnavailableReasonSchema = z.string().max(500).refine(isNotBlank, "must not be blank").nullable();

/** Fields shared by a feedback draft and a stored feedback record. */
const contentFields = {
  schemaVersion: schemaVersionSchema,
  pageUrl: pageUrlSchema,
  target: feedbackTargetSchema.nullable(),
  activeVariants: activeVariantsSchema,
  /** Why no screenshot was captured; `null` when one was, or none was attempted. */
  screenshotUnavailableReason: screenshotUnavailableReasonSchema,
  /**
   * Groups feedback the user sent together from the bar's draft tray, so an agent can take it as one unit. Absent on
   * feedback sent on its own and on feedback from bars that predate batches.
   */
  batchId: idSchema.optional(),
  /**
   * How many comments the batch holds once it is all sent; with {@link batchId}. The bar posts a batch's comments one
   * at a time, so an agent that sees fewer items than this knows more are on their way.
   */
  batchSize: z.number().int().positive().max(1000).optional(),
  /** This comment's place in its batch, from 0; a retried comment keeps it, so a duplicate is not counted twice. */
  batchIndex: z.number().int().nonnegative().max(999).optional(),
  /** The page's dev controls when the comment was made; absent when the page has none, and from older bars. */
  devState: devStateSchema.optional(),
};

const commentFields = { kind: z.literal("comment"), text: nonBlankText };
/** `choice` is the winning variant; `text` is an optional note. */
const chooseVariantFields = {
  kind: z.literal("choose_variant"),
  text: z.string().max(20_000),
  choice: activeVariantSchema,
};

/**
 * Bar -> daemon: a new feedback item before the daemon assigns ids and status. Sent as the
 * `feedback` part of a multipart `POST /feedback`, with optional `screenshot` (image/png) and
 * `evidence` (application/json) file parts. `evidenceWindow` describes the `evidence` part.
 */
const draftFields = {
  evidenceWindow: evidenceWindowSchema.nullable(),
  /**
   * Continues a batch the store already holds: the id of a stored record of the same {@link batchId}, which the bar was
   * told it stored. The daemon checks, as part of the write, that this record is still in its feedback folder with the
   * same batchId, and otherwise refuses the draft (`batch_changed`) and stores nothing, so a batch is never continued in
   * a store that was cleared or replaced. Not stored. Absent on a batch's first comment and from bars that predate it.
   */
  batchContinues: idSchema.optional(),
  /**
   * The bar's id for this draft, the same on every send of it. The daemon files a draft whose attempt it already
   * stored once, answering with the earlier item: a resend made while the first send was still on its way (its answer
   * lost) does not file the comment twice. Not stored. Absent from bars that predate it.
   */
  attemptId: idSchema.optional(),
};

export const feedbackDraftSchema = z.discriminatedUnion("kind", [
  z.object({ ...contentFields, ...commentFields, ...draftFields }),
  z.object({ ...contentFields, ...chooseVariantFields, ...draftFields }),
]).superRefine((draft, context) => {
  if (draft.batchContinues !== undefined && draft.batchId === undefined) {
    context.addIssue({ code: "custom", path: ["batchContinues"], message: "needs the batchId of the batch it continues" });
  }
});

const recordFields = {
  id: idSchema,
  screenshot: screenshotAttachmentSchema.nullable(),
  evidence: evidenceRefSchema.nullable(),
  replies: z.array(replySchema),
  status: feedbackStatusSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  /**
   * What happened to each event of the thread, by {@link eventKeySchema event key}. Absent on an item no delivery was
   * recorded for yet, as in stores that predate it; read it through {@link feedbackDelivery}, which covers both.
   * Accepts any value here; {@link checkDelivery} validates it, as that takes the item's events.
   */
  delivery: z.custom<Record<string, EventDelivery>>().optional(),
  /**
   * Set while the bar's own agent has the thread: the user pressed "Ask agent" on it, or one of that agent's turns
   * started. Agents that wait on feedback are not given such an item's events and cannot claim it (`working`), so
   * two agents never work on one item. Cleared when the user turns "Ask agent" off. Absent otherwise, and in stores
   * that predate it.
   */
  barAgent: z.object({ since: timestampSchema }).optional(),
};

/**
 * Validates the `delivery` of a parsed record. A delivery record holds at least one event key of this item (see
 * {@link feedbackEvents}), and one with a malformed entry is refused. Older versions kept record fields they did not
 * know, so any value with none of this item's event keys is unrelated: it is dropped, and the record reads as one
 * without a delivery record. A well-formed entry whose key is none of this item's events, such as an agent reply's, is
 * left out rather than refused, so it never makes a stored record unreadable. `feedback` is the parser's own copy,
 * never the input.
 */
function checkDelivery(feedback: Feedback, context: z.RefinementCtx): void {
  const delivery: unknown = feedback.delivery;
  const eventKeys = new Set(feedbackEvents(feedback).map(({ key }) => key));
  if (
    typeof delivery !== "object"
    || delivery === null
    || Array.isArray(delivery)
    || ![...eventKeys].some((key) => Object.hasOwn(delivery, key))
  ) {
    delete feedback.delivery;
    return;
  }
  const result = deliveryRecordSchema.safeParse(delivery);
  if (result.success) {
    feedback.delivery = Object.fromEntries(Object.entries(result.data).filter(([key]) => eventKeys.has(key)));
    return;
  }
  for (const { path, message } of result.error.issues) {
    context.addIssue({ code: "custom", path: ["delivery", ...path], message });
  }
}

/** A stored feedback item with its thread: `.iterbar/feedback/<id>/feedback.json` and daemon responses. */
export const feedbackSchema = z.discriminatedUnion("kind", [
  z.object({ ...contentFields, ...commentFields, ...recordFields }),
  z.object({ ...contentFields, ...chooseVariantFields, ...recordFields }),
]).superRefine((feedback, context) => {
  checkDelivery(feedback, context);
  if (feedback.screenshot && feedback.screenshotUnavailableReason !== null) {
    context.addIssue({
      code: "custom",
      path: ["screenshotUnavailableReason"],
      message: "must be null when a screenshot is attached",
    });
  }
  if (Date.parse(feedback.updatedAt) < Date.parse(feedback.createdAt)) {
    context.addIssue({ code: "custom", path: ["updatedAt"], message: "must not precede createdAt" });
  }
  const ids = [feedback.screenshot?.id, feedback.evidence?.attachment.id].filter(Boolean);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["evidence", "attachment", "id"], message: "attachment ids must be unique" });
  }
  if (new Set(feedback.replies.map((reply) => reply.id)).size !== feedback.replies.length) {
    context.addIssue({ code: "custom", path: ["replies"], message: "reply ids must be unique" });
  }
});

export type FeedbackKind = z.infer<typeof feedbackKindSchema>;
export type FeedbackStatus = z.infer<typeof feedbackStatusSchema>;
export type BoundingBox = z.infer<typeof boundingBoxSchema>;
export type SourceLocation = z.infer<typeof sourceLocationSchema>;
export type FeedbackTarget = z.infer<typeof feedbackTargetSchema>;
export type ScreenshotAttachment = z.infer<typeof screenshotAttachmentSchema>;
export type EvidenceAttachment = z.infer<typeof evidenceAttachmentSchema>;
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;
export type EvidenceWindow = z.infer<typeof evidenceWindowSchema>;
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type ReplyAuthor = z.infer<typeof replyAuthorSchema>;
export type Reply = z.infer<typeof replySchema>;
export type EventDelivery = z.infer<typeof eventDeliverySchema>;
export type DevStateControlKind = z.infer<typeof devStateControlKindSchema>;
export type DevStateControl = z.infer<typeof devStateControlSchema>;
export type DevStateAction = z.infer<typeof devStateActionSchema>;
export type DevStateClock = z.infer<typeof devStateClockSchema>;
export type DevState = z.infer<typeof devStateSchema>;
export type FeedbackDraft = z.infer<typeof feedbackDraftSchema>;
export type Feedback = z.infer<typeof feedbackSchema>;

/**
 * Something a user did that an agent waits for: a new feedback item (`created`) or a user reply in an existing
 * thread. Agent replies and status changes are not events, so an agent never wakes itself up.
 */
export interface FeedbackEvent {
  /** `feedback:<id>` or `reply:<id>`. */
  readonly key: string;
  readonly feedbackId: string;
  /** Epoch milliseconds. */
  readonly at: number;
  readonly kind: "created" | "user_reply";
  readonly replyId?: string;
}

/** Every event of `feedback`: the item itself, then its user replies in thread order. */
export function feedbackEvents(feedback: Feedback): FeedbackEvent[] {
  const events: FeedbackEvent[] = [
    { key: feedbackEventKey(feedback.id), feedbackId: feedback.id, at: Date.parse(feedback.createdAt), kind: "created" },
  ];
  for (const reply of feedback.replies) {
    if (reply.author.kind !== "user") continue;
    events.push({
      key: replyEventKey(reply.id), feedbackId: feedback.id, at: Date.parse(reply.createdAt), kind: "user_reply", replyId: reply.id,
    });
  }
  return events;
}

/** Statuses that count as handled on an item without a `delivery` record. */
const HANDLED_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["done", "resolved", "archived"]);

/**
 * The delivery of every event of `feedback`, by event key, in the order of {@link feedbackEvents}.
 *
 * With a `delivery` record, the record alone decides: an event it does not list is pending, whatever the status, so a
 * new user reply on a done thread is. Without one the status decides: every event of a `done`, `resolved` or
 * `archived` item counts as acknowledged when the item was last updated, and every event of any other item is pending.
 *
 * A writer that adds the first `delivery` record to an item, or a user reply to an item without one, must store this
 * whole result as it was before the change; otherwise events the status counted as acknowledged would turn pending, or
 * the new reply would count as acknowledged. A stored record with none of the item's event keys reads as absent.
 */
export function feedbackDelivery(feedback: Feedback): Record<string, EventDelivery> {
  const { delivery } = feedback;
  const unrecorded: EventDelivery = !delivery && HANDLED_STATUSES.has(feedback.status)
    ? { acknowledgedAt: feedback.updatedAt }
    : {};
  return Object.fromEntries(feedbackEvents(feedback).map(({ key }) => [key, { ...(delivery?.[key] ?? unrecorded) }]));
}

/** The keys of the events of `feedback` no agent has acknowledged, in thread order (see {@link feedbackDelivery}). */
export function pendingEventKeys(feedback: Feedback): string[] {
  return Object.entries(feedbackDelivery(feedback))
    .filter(([, delivery]) => delivery.acknowledgedAt === undefined)
    .map(([key]) => key);
}

/** Formats a {@link SOURCE_ATTRIBUTE} value. */
export function formatSourceLocation(location: SourceLocation): string {
  return `${location.path}:${location.line}:${location.column}`;
}

/** Parses a {@link SOURCE_ATTRIBUTE} value; returns `null` for anything that is not `path:line:column`. */
export function parseSourceLocation(value: string | null | undefined): SourceLocation | null {
  const match = /^(.+):(\d+):(\d+)$/.exec(value ?? "");
  if (!match) return null;
  const result = sourceLocationSchema.safeParse({ path: match[1], line: Number(match[2]), column: Number(match[3]) });
  return result.success ? result.data : null;
}

/**
 * A version 1 feedback record or draft: its active variants, and the choice of a variant choice, take the version 2
 * field names. Nothing else is renamed (a comment's extension field named `choice` keeps its fields).
 */
function upgradeLegacyFeedback(input: unknown): unknown {
  const kind = (input as { kind?: unknown } | null)?.kind;
  return legacyUpgrade.message(input, {
    activeVariants: legacyUpgrade.each(legacyUpgrade.variantField),
    ...(kind === "choose_variant" ? { choice: legacyUpgrade.variantField } : {}),
  });
}

withLegacyUpgrade(feedbackDraftSchema, upgradeLegacyFeedback);
withLegacyUpgrade(feedbackSchema, upgradeLegacyFeedback);
