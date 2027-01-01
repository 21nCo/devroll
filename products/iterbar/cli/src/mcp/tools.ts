import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import {
  ANNOUNCEMENT_GRACE_SECONDS,
  announcementRequestSchema,
  DEFAULT_ANNOUNCEMENT_SECONDS,
  feedbackKindSchema,
  feedbackStatusSchema,
  idSchema,
  MAX_ANNOUNCEMENT_ETA_SECONDS,
  MAX_ANNOUNCEMENT_NOTE_LENGTH,
  pageUrlSchema,
  pendingEventKeys,
  timestampSchema,
  type Announcement,
  type AttachmentRef,
  type Feedback,
  type ReplyAuthor,
} from "@iterbar/core";
import { attachmentPath } from "@iterbar/core/node";
import { z } from "zod";
import { cursorProvenBy, decodeCursor, encodeCursor, observe, type FeedbackEvent } from "./cursor.js";
import { DAEMON_REQUEST_TIMEOUT_MS, type DaemonClient } from "./daemon-client.js";
import { DeliveryMarks } from "./delivery.js";
import { IterbarToolError } from "./errors.js";
import { countUnacknowledged, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, MIN_WAIT_REQUEST_MS, waitForFeedback } from "./wait.js";
import { reconcileSlot } from "./winner-picks.js";

/**
 * Most attachment bytes one `get_batch` returns inline; the rest are referenced by their file paths, so a large batch
 * still fits in one tool result.
 */
export const MAX_BATCH_INLINE_BYTES = 24 * 1024 * 1024;

/** Largest evidence attachment returned inline by `get_feedback`; a larger one is referenced by its file path. */
export const MAX_INLINE_EVIDENCE_BYTES = 1024 * 1024;

/** Statuses an agent posts. `open` is where new feedback starts; agents never reopen a thread. */
export const AGENT_STATUSES = ["working", "needs-info", "done", "resolved"] as const;

export interface ToolContext {
  readonly server: McpServer;
  readonly client: DaemonClient;
  /** Aborted when the MCP server closes, which ends every wait. */
  readonly closing: AbortSignal;
  /** How often a waiting `wait_for_feedback` sends a progress notification, when the client asked for progress. */
  readonly heartbeatMs: number;
  readonly onError: (error: unknown) => void;
}

export function success(structured: Record<string, unknown>, extra: readonly ContentBlock[] = []): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }, ...extra], structuredContent: structured };
}

function failure(error: IterbarToolError): CallToolResult {
  const body = { error: { code: error.code, message: error.message }, ...error.details };
  const details = Object.keys(error.details).length ? `\n${JSON.stringify(error.details)}` : "";
  return { isError: true, content: [{ type: "text", text: `${error.code}: ${error.message}${details}` }], structuredContent: body };
}

/** Runs a tool body, turning every failure into a typed tool error; unexpected ones are also reported. */
export async function run(
  context: ToolContext, body: () => Promise<CallToolResult>, signal?: AbortSignal,
): Promise<CallToolResult> {
  try {
    signal?.throwIfAborted();
    return await body();
  } catch (error) {
    if (signal?.aborted) return failure(new IterbarToolError("internal", "The tool call was cancelled"));
    if (error instanceof IterbarToolError) return failure(error);
    context.onError(error);
    return failure(new IterbarToolError("internal", `Unexpected error: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** The reply author for this connection: the agent, named after the MCP client when it says who it is. */
export function agentAuthor(server: McpServer): ReplyAuthor {
  const name = server.server.getClientVersion()?.name?.trim().slice(0, 100);
  return { kind: "agent", name: name || null };
}

function attachmentsOf(feedback: Feedback): AttachmentRef[] {
  return [feedback.screenshot, feedback.evidence?.attachment].filter((ref): ref is AttachmentRef => Boolean(ref));
}

function describeEvents(events: readonly FeedbackEvent[]) {
  return events.map((event) => ({
    feedbackId: event.feedbackId,
    kind: event.kind,
    at: new Date(event.at).toISOString(),
    ...(event.replyId ? { replyId: event.replyId } : {}),
  }));
}

/**
 * How an agent recognises an event it already handled. Delivery is at least once: when a cursor cannot keep every key
 * (a very large burst, or a wait whose timeout cut its compaction short), it keeps its watermark and forgets keys, so
 * events come back rather than being skipped. Only the event's own id proves it was handled: a later agent reply does
 * not, since a user may have replied while the agent worked. Shared by the server instructions and tool descriptions.
 */
export const HANDLED_EVENT_RULE =
  "Events are delivered at least once: after a very large burst, or when a wait's timeout cuts its cursor upkeep " +
  "short, an event you already got can come back. A created event is identified by its feedbackId and a user_reply " +
  "event by its replyId: remember the ones you have handled (a user reply you read and answered counts) and skip an " +
  "event you already handled or that the stored backlog shows is acknowledged. The exception is a thread the user " +
  "reopened: an open thread whose original-feedback key is pending again needs handling, also when you handled its " +
  "created event before. Look for pending events, " +
  "including a user reply that arrived while you were working, " +
  "even when your own reply now comes after it.";

/**
 * What still needs the agent when a session starts or ends. A listing without a cursor counts everything as seen, a
 * user reply leaves a thread's status as it was, and who wrote a thread's last reply does not show whether an earlier
 * user reply was read: a user can reply on a resolved thread, or between the agent's get_feedback and its reply, and
 * the session can end before a cursor call returns that reply. So a session starts by checking the replies of every
 * listed item, using stored acknowledgement to decide which events still need handling. It re-reads a thread right
 * before finishing it and checks for pending work before stopping. Shared by the server and tool descriptions.
 */
export const SESSION_RULE =
  "A listing without a cursor counts everything sent before it as seen, so at the start of a session check every " +
  "item it returns, whatever its status, resolved and done ones included, using the replies each item carries. " +
  "Call list_unacknowledged_feedback at startup and after a poll reports pending keys or an unknown count (null). Use its pendingKeys to " +
  "decide what still needs handling, even if an event was returned by a cursor poll or the thread is still open. " +
  "Use list_feedback to resume unfinished working items left by an interrupted session after checking that no agent " +
  "is still working on them. Claiming acknowledges the original feedback, so these items may be absent from the pending list. " +
  "On an archived, done or resolved thread, a pending original-feedback key needs no code or status change. " +
  "Clear it with acknowledge_feedback after handling any pending user replies you read. Handle other pending new feedback. " +
  "An open thread whose original-feedback key is pending again was reopened by the user and needs handling, also " +
  "when you handled that event before. " +
  "An acknowledgement never settles a winner pick: get_slot_picks decides what the pick still needs, also when the " +
  "pending list omits it. " +
  "Among pending replies, answer any user reply that no later agent reply answers, judged by what the replies say, " +
  "not by who wrote last. " +
  "Such a reply on a resolved or done thread reopens it: set_status working and " +
  "handle it like new feedback, except on a winner pick (a choose_variant item, or a comment get_slot_picks lists " +
  "as a pick), which a reply never reopens: answer it through get_slot_picks and the skill's collapse steps. For that check, call get_feedback only when you need an item's detail, with " +
  "includeAttachments: false unless you need its screenshot or evidence. For actionable feedback, read it first, " +
  "set_status working with expectedStatus, then make the change. Right before you reply and set a thread " +
  "done or needs-info, read it again with get_feedback so your reply covers every user reply in it. Before you stop, " +
  "call list_feedback without filters and with your latest cursor once more. " +
  "Before you stop, list_unacknowledged_feedback must return an empty items list. Read and handle its pending events " +
  "even if your cursor is past them. Use acknowledge_feedback for a thread you have read and handled that needs no reply or status change.";

/**
 * When an agent announces a preview update, and that it does so instead of replying in a thread. Shared by the server
 * instructions and the tool description.
 */
export const ANNOUNCE_RULE =
  "Before a change that interrupts the running preview (switching branches, installing dependencies, restarting the " +
  "dev server, a migration, a large edit), call announce_update with a short note and, when you can estimate it, " +
  "etaSeconds. Announce instead of replying: never post a reply in a feedback thread only to say that the preview is " +
  "about to change; a reply says what you did or asks a question. Once the preview is ready again, call " +
  "announce_update with clear: true. The bar shows the note until then, until it expires or until the page loads " +
  "again; the user may not be looking, so do not count on the user having seen one. An announcement is not feedback: " +
  "it creates no thread, changes no status and never ends a wait_for_feedback.";

const cursorInput = z.string().max(1_000_000).optional();

const feedbackId = idSchema.describe("The feedback item's id, as returned by list_feedback, wait_for_feedback or list_unacknowledged_feedback.");

/** The items of `items` in batch `batchId`. */
function inBatch(items: readonly Feedback[], batchId: string): Feedback[] {
  return items.filter((item) => item.batchId === batchId);
}

/** Reads `feedback`'s attachment references and, when `inline`, their contents as content blocks. */
async function readAttachments(
  client: DaemonClient, feedback: Feedback, inline: boolean, budget: { remaining: number } = { remaining: Infinity },
) {
  const blocks: ContentBlock[] = [];
  const attachments = [];
  for (const ref of attachmentsOf(feedback)) {
    const path = attachmentPath(client.paths.projectRoot, feedback.id, ref);
    let inlined = false;
    if (inline && (ref.kind === "screenshot" || ref.byteLength <= MAX_INLINE_EVIDENCE_BYTES) && ref.byteLength <= budget.remaining) {
      budget.remaining -= ref.byteLength;
      const data = Buffer.from(await client.getAttachment(feedback.id, ref.id));
      blocks.push(ref.kind === "screenshot"
        ? { type: "image", data: data.toString("base64"), mimeType: ref.mediaType }
        : { type: "resource", resource: { uri: pathToFileURL(path).href, mimeType: ref.mediaType, text: data.toString("utf8") } });
      inlined = true;
    }
    attachments.push({ id: ref.id, kind: ref.kind, mediaType: ref.mediaType, byteLength: ref.byteLength, path, inlined });
  }
  return { attachments, blocks };
}

/** The project-wide pending count of a result, or `null` with what to do instead when it could not be read. */
function pendingCount(unacknowledged: number | null) {
  return unacknowledged === null ? {
    unacknowledged,
    unacknowledgedUnavailable: "The full feedback listing could not be read. Call list_unacknowledged_feedback to check pending work.",
  } : { unacknowledged };
}

/** Whether `a` and `b` are the same announcement; the daemon gives announcements no id. */
function sameAnnouncement(a: Announcement, b: Announcement): boolean {
  return a.note === b.note && a.announcedAt === b.announcedAt && a.expiresAt === b.expiresAt;
}

/** A read that stores who received the feedback: it writes, removes nothing, and repeating it changes nothing more. */
const RECORDS_DELIVERY = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Registers the Iterbar feedback tools on `context.server`; each one is a client of the project's daemon. */
export function registerTools(context: ToolContext): void {
  const { server, client } = context;
  /** Delivery is recorded under the name this connection's replies carry. */
  const marks = new DeliveryMarks(client, () => agentAuthor(server).name);

  server.registerTool("list_feedback", {
    title: "List Iterbar feedback",
    description:
      "List feedback items (comments and variant choices) that users sent from the Iterbar dev bar, oldest first, each " +
      "with its thread of replies, status and attachment references. Filters are optional. Also returns a cursor for " +
      "wait_for_feedback. Pass your latest cursor in: without filters, the result says what is new since that cursor " +
      "and the cursor moves past it; with filters, your cursor comes back unchanged, so nothing the filters hid is " +
      "skipped, but the items it shows come back too. Use filters to look things up and the unacknowledged list to " +
      "find pending work. An unfiltered listing also returns controlRuns: the latest dev control runs agents made " +
      "with run_control (oldest first, large values truncated), history to read, never work to handle, and " +
      "unacknowledged, the number of pending event keys across all threads, or null if the count could not be read. " + SESSION_RULE + " " + HANDLED_EVENT_RULE,
    inputSchema: {
      status: feedbackStatusSchema.optional().describe("Only items with this status (a lookup; it leaves your cursor unchanged)."),
      kind: feedbackKindSchema.optional().describe("\"comment\" or \"choose_variant\"."),
      since: timestampSchema.optional().describe("Only items updated at or after this ISO 8601 timestamp."),
      batchId: idSchema.optional().describe(
        "Only items the user sent together in this batch (an item's batchId). Use get_batch to read a batch in full.",
      ),
      cursor: cursorInput.describe("Your latest cursor from list_feedback or wait_for_feedback."),
    },
    annotations: RECORDS_DELIVERY,
  }, (input, { signal }) => run(context, async () => {
    const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const filtered = input.status !== undefined || input.kind !== undefined || input.since !== undefined
      || input.batchId !== undefined;
    // Lists every item updated at or after `since`; observe() uses it to keep a cursor small enough to issue.
    let relisted = false;
    const relist = async (since: string | undefined) => {
      const more = await client.listFeedback(since === undefined ? {} : { since });
      relisted = true;
      return more;
    };
    // Items merged from several listings can hold a thread deleted in between, so they are counted from a new listing.
    // The feedback and its cursor are complete by then, so a failed count never costs the agent the result.
    const countPending = async (items: readonly Feedback[]) => pendingCount(
      relisted ? await client.listFeedback().then(countUnacknowledged).catch(() => null) : countUnacknowledged(items));
    if (!filtered) {
      // The control runs agents made on the dev page are listed next to the feedback; they are not events.
      const { items, controlRuns } = await client.listFeedbackAndRuns();
      if (cursor) {
        // Every listed event is shown to the agent, so the cursor may move past all of them.
        const observed = await observe(cursor, items, relist);
        const count = await countPending(observed.items);
        const delivery = await marks.record(observed.items, signal);
        return success({
          items: observed.items, events: describeEvents(observed.events), controlRuns, cursor: encodeCursor(observed.cursor),
          ...count, ...delivery,
        });
      }
      // A second listing proves when the first was committed, so the cursor keeps only the newest events by key.
      const observed = await observe(cursorProvenBy(items), await client.listFeedback(), relist);
      const count = await countPending(observed.items);
      const delivery = await marks.record(observed.items, signal);
      return success({
        items: observed.items, controlRuns, cursor: encodeCursor(observed.cursor), ...count, ...delivery,
      });
    }
    // The agent sees only the filtered items, so the cursor must not count anything else as seen: an agent's cursor
    // comes back unchanged. Without one, the cursor starts now; it is taken before the filtered listing, so an item
    // that arrives in between is handed over again by the next wait, never skipped.
    const next = cursor ?? (await observe(cursorProvenBy(await client.listFeedback()), await client.listFeedback(), relist)).cursor;
    const listed = await client.listFeedback({
      ...(input.status ? { status: input.status } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.since ? { since: input.since } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
    });
    // A daemon from before batches ignores the batchId filter, so it is applied here as well.
    const items = input.batchId ? inBatch(listed, input.batchId) : listed;
    // A lookup is not a delivery, but the agent has read these threads.
    if (!signal.aborted) marks.show(items);
    return success({ items, cursor: encodeCursor(next) });
  }));

  server.registerTool("list_unacknowledged_feedback", {
    title: "List unacknowledged Iterbar feedback",
    description:
      "List every thread with at least one unacknowledged event, oldest first, including delivered feedback and " +
      "user replies on done threads. Each item carries pendingKeys. This lookup leaves delivery and your cursor " +
      "unchanged. Before you stop, this tool must return an empty items list. An older daemon returns daemon_outdated.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ signal }) => {
    const ended = AbortSignal.any([signal, context.closing]);
    return run(context, async () => {
      const listed = await client.listFeedback({}, ended, "reopenPending");
      const items = listed.map((item) => ({ ...item, pendingKeys: pendingEventKeys(item) }))
        .filter((item) => item.pendingKeys.length > 0);
      ended.throwIfAborted();
      marks.show(items);
      return success({ items });
    }, ended);
  });

  server.registerTool("acknowledge_feedback", {
    title: "Acknowledge Iterbar feedback",
    description:
      "Acknowledge a thread you have handled without posting a reply or changing its status. Acknowledges the " +
      "original feedback and the user replies this connection already showed you, for all agents. Read the thread " +
      "first. Unseen replies remain pending. Returns the acknowledged events and their delivery marks. Fails with " +
      "status_changed when the original feedback is still pending and the thread's status is no longer the one you saw: " +
      "it then stays pending. Original feedback that is already acknowledged is confirmed again, whatever the status. " +
      "An older daemon returns daemon_outdated and changes nothing.",
    inputSchema: { feedbackId },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input, { signal }) => {
    const ended = AbortSignal.any([signal, context.closing]);
    return run(context, async () => success({ events: await marks.acknowledgeFeedback(input.feedbackId, ended) }), ended);
  });

  server.registerTool("get_feedback", {
    title: "Read Iterbar feedback",
    description:
      "Read one feedback item with its thread, target element, source location, active variants and, for a comment " +
      "made on a page with dev controls, its devState (control states and the latest runs, to replay in order with " +
      "run_control on a freshly loaded page, never the user's). By default its " +
      "attachments are included: the screenshot as an image and the runtime evidence (console, network and errors " +
      "around the moment it was sent) as JSON. Each attachment's file path is also given.",
    inputSchema: {
      feedbackId,
      includeAttachments: z.boolean().default(true).describe("Return the screenshot and evidence contents (default true)."),
    },
    annotations: RECORDS_DELIVERY,
  }, (input, { signal }) => run(context, async () => {
    const feedback = await client.getFeedback(input.feedbackId);
    const { attachments, blocks } = await readAttachments(client, feedback, input.includeAttachments);
    return success({ feedback, attachments, ...await marks.record([feedback], signal) }, blocks);
  }));

  server.registerTool("get_batch", {
    title: "Read an Iterbar batch",
    description:
      "Read every feedback item the user sent together in one batch from the bar's draft tray, in the order they were " +
      "put in the tray, each with its thread, target element, source location and active variants. Items share a batchId (shown on " +
      "each item by list_feedback and wait_for_feedback). By default each item's screenshot is included as an image, " +
      "labelled with the item's id, and evidence as JSON, up to 24 MiB in all; past that an attachment has inlined: " +
      "false and is read from its path. The bar posts a batch one comment at a time: expectedCount is " +
      "how many it holds once all are sent, and complete says whether all have arrived. When complete is false and " +
      "lastArrivedAt is under a minute ago, wait_for_feedback with timeoutSeconds no longer than what is left of that " +
      "minute and call get_batch again; otherwise the rest was " +
      "not sent (the user may have dropped a failed comment). Read the whole batch for context. Use " +
      "list_unacknowledged_feedback to select only items whose original feedback is pending and actionable, and add " +
      "the unfinished working items you are resuming from this result: claiming acknowledged them, so that list may omit them. Leave acknowledged open items alone and handle later user replies " +
      "separately. Work through the selected items as one change: set them working, make the edits, reply and set " +
      "each one done. A comment retried later arrives on its own. A selected entry with supersededBy " +
      "is an earlier copy of a comment the user sent again (perhaps edited): reply that it was sent again and set it " +
      "resolved. Act on the named copy only if it also needs action. Judge the newest copy against the code as it is now: if the " +
      "code already does what it asks, reply that it is done and set it done; otherwise make the change.",
    inputSchema: {
      batchId: idSchema.describe("The batch's id: the batchId of any item in it."),
      includeAttachments: z.boolean().default(true).describe("Return each item's screenshot and evidence contents (default true)."),
    },
    annotations: RECORDS_DELIVERY,
  }, (input, { signal }) => run(context, async () => {
    // A daemon from before batches ignores the filter and lists everything, so membership is checked here too.
    const items = inBatch(await client.listFeedback({ batchId: input.batchId }), input.batchId);
    if (items.length === 0) throw new IterbarToolError("not_found", `No feedback has batchId ${input.batchId}`);
    // The newest item's size is the latest the bar knew: a draft withdrawn after a failed send lowers it.
    // Items come in the store's time order, oldest first, whatever offsets their timestamps carry.
    const expectedCount = [...items].reverse().find((item) => item.batchSize !== undefined)?.batchSize ?? null;
    // A comment stored twice (a retry after a lost answer) keeps its index, so it is counted once.
    // Copies of one comment share its index and count once; comments without an index count each.
    const indexes = new Set(items.flatMap((item) => (item.batchIndex === undefined ? [] : [item.batchIndex])));
    const arrived = indexes.size + items.filter((item) => item.batchIndex === undefined).length;
    const lastArrivedAt = items.at(-1)!.createdAt;
    const blocks: ContentBlock[] = [];
    const entries = [];
    // A comment sent again after a lost answer (perhaps edited) shares its batchIndex with the earlier copies; the
    // newest copy (items come oldest first) is the one the user means, and it supersedes the others.
    const newestOfIndex = new Map<number, string>();
    for (const feedback of items) if (feedback.batchIndex !== undefined) newestOfIndex.set(feedback.batchIndex, feedback.id);
    const budget = { remaining: MAX_BATCH_INLINE_BYTES };
    // In the order the user put them in the tray (by index), so a retried comment does not move; items without an
    // index keep their arrival order, after the indexed ones.
    const ordered = items.map((item, arrival) => ({ item, arrival })).sort((left, right) =>
      (left.item.batchIndex ?? Infinity) - (right.item.batchIndex ?? Infinity) || left.arrival - right.arrival)
      .map(({ item }) => item);
    for (const feedback of ordered) {
      const read = await readAttachments(client, feedback, input.includeAttachments, budget);
      if (read.blocks.length) blocks.push({ type: "text", text: `Attachments of ${feedback.id}:` }, ...read.blocks);
      const newest = feedback.batchIndex === undefined ? undefined : newestOfIndex.get(feedback.batchIndex);
      entries.push({ feedback, attachments: read.attachments, ...(newest && newest !== feedback.id ? { supersededBy: newest } : {}) });
    }
    return success({
      batchId: input.batchId,
      count: items.length,
      expectedCount,
      complete: expectedCount === null ? null : arrived >= expectedCount,
      lastArrivedAt,
      items: entries,
      ...await marks.record(items, signal),
    }, blocks);
  }));

  server.registerTool("reply", {
    title: "Reply to Iterbar feedback",
    description:
      "Post a reply in a feedback item's thread, shown to the user in the dev bar. Use it to say what you changed, or " +
      "to ask a question (then set the status to needs-info).",
    inputSchema: {
      feedbackId,
      text: z.string().max(20_000).refine((text) => text.trim().length > 0, "must not be blank").describe("The reply, plain text."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => run(context, async () => {
    return success({ ...await marks.acknowledge(() => client.reply(input.feedbackId, agentAuthor(server), input.text)) });
  }));

  server.registerTool("set_status", {
    title: "Set Iterbar feedback status",
    description:
      "Post a feedback item's status, shown live in the dev bar: \"working\" when you start on it, \"needs-info\" when " +
      "you asked a question, \"done\" when the change is made or nothing more is needed. \"resolved\" is an older " +
      "name for \"done\"; the bar shows both as Done. Every change after reading an item passes expectedStatus: the " +
      "status you last read. Set no status over an item that read showed archived, resolved or done, unless a user " +
      "reply in it reopens it (\"working\"). " +
      "The change is then made only while the item still has it; otherwise the tool fails with status_changed and " +
      "changes nothing (the user archived it meanwhile, or another agent claimed it): read it again before acting. " +
      "\"working\" also fails with status_changed on an item that carries barAgent: the user handed it to the agent " +
      "in the bar, so leave it alone. If you are that built-in agent, your linked item is already working. " +
      "Use expectedStatus working to set done or needs-info on it.",
    inputSchema: {
      feedbackId,
      status: z.enum(AGENT_STATUSES).describe("working, needs-info or done (resolved is an older name for done)."),
      expectedStatus: feedbackStatusSchema.optional().describe(
        "Change the status only while the item still has this one, as you last read it; otherwise fail with status_changed.",
      ),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => run(context, async () => {
    return success({ ...await marks.acknowledge(() => client.setStatus(input.feedbackId, input.status, input.expectedStatus)) });
  }));

  server.registerTool("get_slot_picks", {
    title: "Read a slot's winner picks",
    description:
      "Read every winner pick for one Variants slot, oldest first (by when it was made, then id), and what to do next. " +
      "A pick is a choose_variant item for the slot, a comment you name in commentPicks after reading it as choosing " +
      "exactly one variant of this slot, or a comment one of your record lines names for this slot. Your replies on a " +
      "pick record what you did by a first line naming its variant and slot: \"Rendering variant `<variant>` of slot " +
      "`<slot>`.\" before a render edit, \"Applied variant …\" once it is recorded done, \"Not applying variant …\" " +
      "when you close it unapplied, \"Asking about variant …\" when you set it needs-info, \"Put back the render " +
      "before variant …\" when you undo your render edit, \"Clean up the other variants?\" to ask before deleting the " +
      "discarded code, and \"Cleaned up.\" after deleting it on the user's yes (for a " +
      "comment a reply made a pick, end each line that names a variant and slot with \" from reply `<replyId>`.\"). A reply that answers user replies has " +
      "the line \"Read up to reply `<replyId>`.\": a user reply no such line covers is unread whoever wrote last, sends " +
      "the pick to review, and makes a later Applied line not count. A pick is applied once a counted Applied line " +
      "follows its done; otherwise done or resolved means closed without being applied, archived means withdrawn, " +
      "needs-info means waiting for the user, and open or working means eligible. next is the newest eligible or " +
      "waiting pick after the newest applied one; applied is the variant the newest applied pick (appliedBy) set, and " +
      "cleanup says where its clean-up stands: ask, await the user's answer, answered (delete only on an explicit " +
      "yes, and only while cleanupReply, the newest user reply after the question, is still that yes, appliedBy is unchanged and the action is still none or close), or null. unrecorded lists picks whose render edit was never " +
      "recorded applied or put back. action says what to do: read the unread comments first, apply next, review " +
      "next's unread user reply first, clarify (change no code while next waits for the user), close the superseded " +
      "picks, or none. fallback lists older picks that stay eligible behind next. Call it again right before every " +
      "code change: act only while it still names the same next.",
    inputSchema: {
      slot: z.string().min(1).max(200).describe("The slot name (choice.slot)."),
      pageUrls: z.array(pageUrlSchema).min(1).max(20).describe(
        "The slot's page URL, and any other URL you found renders the same Variants element."),
      commentPicks: z.array(z.object({
        feedbackId: idSchema,
        variant: z.string().min(1).max(200),
        replyId: idSchema.optional().describe("The user reply that made the comment a pick, when its own text did not."),
      })).max(100).optional()
        .describe("Comments you read as picking exactly one variant of this slot, with that variant."),
      readComments: z.array(idSchema).max(1000).optional()
        .describe("Comments on the slot's pages you read and found are not picks for this slot."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => run(context, async () => {
    const picks = reconcileSlot(
      await client.listFeedback(), input.slot, input.pageUrls, input.commentPicks ?? [], input.readComments ?? []);
    return success({ ...picks });
  }));

  /** The last announcement made through this server, kept once cleared so a repeated clear spares a newer one too. */
  let lastAnnounced: Announcement | null = null;

  server.registerTool("announce_update", {
    title: "Announce a preview update",
    description:
      "Announce to the project's daemon that an update to the preview is coming. " + ANNOUNCE_RULE + " There is one " +
      "announcement at a time: a new one replaces it. It goes away on its own " +
      `${ANNOUNCEMENT_GRACE_SECONDS} seconds after etaSeconds has passed, or after ${DEFAULT_ANNOUNCEMENT_SECONDS} ` +
      "seconds without etaSeconds. Returns the current announcement, or null once cleared. When another agent has " +
      "replaced your announcement, clear: true leaves theirs in place and returns it. Fails with " +
      "daemon_outdated, sending nothing, when the running daemon is older than this tool: go on without announcing.",
    inputSchema: {
      note: announcementRequestSchema.shape.note.describe(
        `What is coming, plain text, at most ${MAX_ANNOUNCEMENT_NOTE_LENGTH} characters. Required unless clear is true.`),
      etaSeconds: announcementRequestSchema.shape.etaSeconds.describe(
        `How many seconds the update should take (1 to ${MAX_ANNOUNCEMENT_ETA_SECONDS}).`),
      clear: z.boolean().optional().describe(
        "true removes the current announcement, unless another agent's has replaced yours; pass it without note and etaSeconds."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => run(context, async () => {
    if (input.clear && input.note === undefined && input.etaSeconds === undefined && lastAnnounced) {
      // Another agent's newer announcement is about its own update, which may still be running.
      const current = await client.getAnnouncement();
      if (current && !sameAnnouncement(current, lastAnnounced)) return success({ announcement: current });
    }
    // The daemon checks how the fields combine and answers invalid_request.
    const announcement = await client.announceUpdate({
      ...(input.note === undefined ? {} : { note: input.note }),
      ...(input.etaSeconds === undefined ? {} : { etaSeconds: input.etaSeconds }),
      ...(input.clear ? { clear: true as const } : {}),
    });
    if (announcement && !input.clear) lastAnnounced = announcement;
    return success({ announcement });
  }));

  server.registerTool("list_slots", {
    title: "List Iterbar slots",
    description:
      "List the variant slots that dev-bar pages reported, per page URL: each slot's variants, default variant, the " +
      "variant currently shown and how many times it is mounted.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => run(context, async () => success({ pages: await client.listSlots() })));

  server.registerTool("wait_for_feedback", {
    title: "Wait for Iterbar feedback",
    description:
      "Block until a user sends new feedback or replies in a thread, or until the timeout passes. Returns the items with " +
      "something new, what is new in each, and a cursor. Pass the cursor from the previous list_feedback or " +
      "wait_for_feedback call so nothing in between is missed, and continue with the cursor it returns; without one, " +
      "only what arrives after the call counts. " +
      "Your own replies and status changes never end the wait. Every result includes unacknowledged, the number " +
      "of pending event keys across all threads, or null if the count could not be read. " + SESSION_RULE + " " + HANDLED_EVENT_RULE,
    inputSchema: {
      cursor: cursorInput.describe("The cursor from the previous list_feedback or wait_for_feedback result."),
      timeoutSeconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(DEFAULT_WAIT_SECONDS)
        .describe(`How long to wait, in seconds (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}).`),
    },
    annotations: RECORDS_DELIVERY,
  }, (input, extra) => {
    const ended = AbortSignal.any([extra.signal, context.closing]);
    return run(context, async () => {
      const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
      const progressToken = extra._meta?.progressToken;
      const deadline = Date.now() + input.timeoutSeconds * 1000;
      return waitForFeedback(client, {
        ...(cursor ? { cursor } : {}),
        timeoutMs: input.timeoutSeconds * 1000,
        signal: ended,
        heartbeatMs: context.heartbeatMs,
        // Progress keeps clients that reset their request timeout on progress waiting for the whole timeout.
        ...(progressToken === undefined ? {} : {
          onHeartbeat: (elapsedMs: number) => {
            void extra.sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                // Seconds elapsed, including time spent finishing the response.
                progress: elapsedMs / 1000,
                message: "Waiting for feedback",
              },
            }).catch(() => undefined);
          },
        }),
      }, async (result) => {
        const finishTime = AbortSignal.timeout(Math.min(Math.max(deadline - Date.now(), MIN_WAIT_REQUEST_MS), DAEMON_REQUEST_TIMEOUT_MS));
        const requests = AbortSignal.any([ended, finishTime]);
        // The event scan and cursor are already complete. If the scan was filtered, count separately within the
        // response budget. A slow count cannot discard that result or consume the time allowed for delivery marks.
        const [unacknowledged, delivery] = await Promise.all([
          result.unacknowledged ?? client.listFeedback({}, requests).then(countUnacknowledged).catch(() => null),
          marks.recordDelivery(result.items, requests),
        ]);
        ended.throwIfAborted();
        const response = success({
          outcome: result.outcome,
          items: result.items,
          events: describeEvents(result.events),
          ...pendingCount(unacknowledged),
          // Missing only when a wait without a cursor timed out before its baseline listings: nothing was handed over.
          ...(result.cursor ? { cursor: encodeCursor(result.cursor) } : {}),
          ...delivery,
        });
        marks.show(result.items);
        return response;
      });
    }, ended);
  });
}
