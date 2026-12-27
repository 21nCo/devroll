import { pendingEventKeys, replyEventKey, type Feedback, type FeedbackStatus } from "@iterbar/core";

/**
 * Where a pick stands in its slot's history:
 * - `eligible`: open or working, and not yet decided;
 * - `waiting`: needs-info, waiting for the user to clarify;
 * - `applied`: closed after the agent recorded it applied (see {@link markerLine});
 * - `closed`: done or resolved without that record: declined, decided by a later pick, or marked done by the user;
 * - `withdrawn`: archived by the user before it was recorded applied;
 * - `replaced`: an earlier copy of a pick the user sent again in the same batch place.
 * - `acknowledged`: an open pick with no pending feedback events.
 */
export type PickState = "eligible" | "waiting" | "applied" | "closed" | "withdrawn" | "replaced" | "acknowledged";

/** What the agent does next for a slot. */
export type SlotAction =
  /** Read the `unread` comments first: any of them may be a pick for this slot. */
  | "read"
  /** Apply `next`. */
  | "apply"
  /** `next` has a user reply the agent has not read: read it first (a decline, a correction, or a question). */
  | "review"
  /** `next` waits for the user (needs-info): change no code. */
  | "clarify"
  /** Close the `superseded` picks; nothing is left to apply. */
  | "close"
  /** Nothing to do for this slot. */
  | "none";

/**
 * The agent's records on a pick's thread, from the first line of its replies (see {@link markerLine}):
 * - `rendering`: it is about to change the render to the variant (the reply names what rendered before);
 * - `applied`: it recorded the pick applied;
 * - `not-applying`: it ended the pick without applying it;
 * - `asking`: it asked the user about the pick and set it needs-info;
 * - `put-back`: it put back the render it changed for the pick;
 * - `cleanup-asked`: it asked the user whether to delete the discarded variants' code after the pick was applied;
 * - `cleaned-up`: it deleted that code, after the user said yes.
 */
export type MarkerKind = "rendering" | "applied" | "not-applying" | "asking" | "put-back" | "cleanup-asked" | "cleaned-up";

/**
 * Where the clean-up after the newest applied pick stands: `ask` the user whether to delete the discarded variants'
 * code, `await` their answer, read their `answered` reply (an unread user reply after the question; delete only on an
 * explicit yes), or null when nothing is left to clean up.
 */
export type CleanupStep = "ask" | "await" | "answered" | null;

export interface PickEvent {
  readonly feedbackId: string;
  /** `choose_variant` for the bar's pick, `comment` for a comment that is a pick. */
  readonly source: "choose_variant" | "comment";
  readonly variant: string;
  readonly pageUrl: string;
  readonly status: FeedbackStatus;
  /** When the pick was made: the item's creation, or the user reply that made a comment a pick. */
  readonly createdAt: string;
  readonly state: PickState;
  /** The agent's newest record on the pick, or null. */
  readonly marker: MarkerKind | null;
  /**
   * The thread has a user reply without a stored acknowledgement or a covering "Read up to reply" line.
   */
  readonly userReplyPending: boolean;
  /** For a `replaced` pick, the copy that replaced it. */
  readonly replacedBy?: string;
}

export interface SlotPicks {
  readonly slot: string;
  /** Every pick for the slot, oldest first: by when it was made, then id, so ties and repeated delivery keep one order. */
  readonly events: readonly PickEvent[];
  /** The variant of the newest applied pick, which the slot should render; null before any pick was recorded applied. */
  readonly applied: string | null;
  /** The newest applied pick's id; null before any pick was recorded applied. */
  readonly appliedBy: string | null;
  /** Where the newest applied pick's clean-up stands. */
  readonly cleanup: CleanupStep;
  /** When `cleanup` is `answered`: the newest user reply after the clean-up question, which deletion waits on. */
  readonly cleanupReply: string | null;
  /** The pick to act on: the newest eligible or waiting pick after the newest applied one. */
  readonly next: PickEvent | null;
  /** Older eligible or waiting picks after the newest applied one: they stay in order, behind `next`. */
  readonly fallback: readonly string[];
  /**
   * Picks to close without applying: eligible or waiting ones older than the newest applied pick, which a later pick
   * decided, and replaced copies that are still open, working or needs-info.
   */
  readonly superseded: readonly string[];
  /** Picks, newest first, whose newest Rendering line has no counted Applied line and no put-back line after it. */
  readonly unrecorded: readonly string[];
  /**
   * Comments on the slot's pages to read before acting: open or working ones in neither `commentPicks` nor
   * `readComments`, and ones of any status (not picks, and not recorded for another slot) whose newest reply is the
   * user's.
   */
  readonly unread: readonly string[];
  readonly action: SlotAction;
}

/** A comment the agent read as a pick of exactly one variant for the slot. */
export interface CommentPick {
  readonly feedbackId: string;
  readonly variant: string;
  /**
   * The user reply that made the comment a pick, when its own text did not: the pick is ordered by that reply. The
   * agent's record lines name it, so a later session keeps that order without it.
   */
  readonly replyId?: string;
}

type SlotMarkerKind = Exclude<MarkerKind, "cleanup-asked" | "cleaned-up">;

const MARKER_WORDS: Readonly<Record<SlotMarkerKind, string>> = {
  rendering: "Rendering",
  applied: "Applied",
  "not-applying": "Not applying",
  asking: "Asking about",
  "put-back": "Put back the render before",
};

/**
 * The first line of the agent's reply that records `kind` for a pick of `variant` in `slot`; `replyId` is the user
 * reply that made a comment the pick, so the pick keeps its place in the history in a later session.
 */
export function markerLine(kind: SlotMarkerKind, variant: string, slot: string, replyId?: string): string {
  const from = replyId === undefined ? "" : ` from reply \`${replyId}\``;
  return `${MARKER_WORDS[kind]} variant \`${variant}\` of slot \`${slot}\`${from}.`;
}

/** The first line of the agent's reply that asks whether to delete the discarded variants' code. */
export const CLEANUP_QUESTION = "Clean up the other variants?";

/** The first line of the agent's reply that records the clean-up after a pick was applied. */
export const CLEANED_UP_MARKER = "Cleaned up.";

/** A later line of the agent's reply naming the newest user reply on the thread that it read and answers. */
export function readLine(replyId: string): string {
  return `Read up to reply \`${replyId}\`.`;
}

const KIND_OF_WORD = new Map(Object.entries(MARKER_WORDS).map(([kind, word]) => [word, kind as SlotMarkerKind]));
const SLOT_MARKER = /^(Rendering|Applied|Not applying|Asking about|Put back the render before) variant `([^`]+)` of slot `([^`]+)`(?: from reply `([^`]+)`)?\.$/;
const READ_LINE = /^Read up to reply `([^`]+)`\.$/;
const OPEN_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["open", "working"]);
const LIVE_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["open", "working", "needs-info"]);

interface Marker {
  readonly kind: MarkerKind;
  /** The reply's place in the thread. */
  readonly at: number;
  readonly variant?: string;
  readonly replyId?: string;
  /** The newest user reply read when this record was posted, its own Read line included (-1 for none). */
  readonly readUpTo: number;
}

/** A thread as the agent recorded it for one slot. */
interface Thread {
  /** The agent's records for the slot, oldest first. */
  readonly markers: readonly Marker[];
  /** The places of user replies no agent reply has read. */
  readonly unreadReplies: readonly number[];
}

function threadOf(item: Feedback, slot: string): Thread {
  const markers: Marker[] = [];
  let readUpTo = -1;
  item.replies.forEach((reply, at) => {
    if (reply.author.kind !== "agent") return;
    const [first = "", ...rest] = reply.text.split("\n").map((line) => line.trim());
    for (const line of rest) {
      const read = READ_LINE.exec(line);
      const index = read ? item.replies.findIndex((entry) => entry.id === read[1] && entry.author.kind === "user") : -1;
      if (index > -1 && index < at) readUpTo = Math.max(readUpTo, index);
    }
    const match = SLOT_MARKER.exec(first);
    if (match) {
      if (match[3] === slot) {
        markers.push({ kind: KIND_OF_WORD.get(match[1]!)!, at, readUpTo, variant: match[2]!, ...(match[4] ? { replyId: match[4] } : {}) });
      }
    } else if (first === CLEANUP_QUESTION) {
      markers.push({ kind: "cleanup-asked", at, readUpTo });
    } else if (first === CLEANED_UP_MARKER) {
      markers.push({ kind: "cleaned-up", at, readUpTo });
    }
  });
  const unreadReplies = item.replies.flatMap((reply, at) => (reply.author.kind === "user" && at > readUpTo ? [at] : []));
  return { markers, unreadReplies };
}

/**
 * The records that count for a pick of `variant`: an Applied line counts only for that variant and only when every
 * user reply before it had been read when it was posted, so a decline that arrived while the agent applied the pick is
 * never hidden by its record, and a later Read line never makes an earlier Applied line count.
 */
function countedMarkers(item: Feedback, thread: Thread, variant: string): Marker[] {
  return thread.markers.filter((marker) => marker.kind !== "applied" || (marker.variant === variant &&
    !item.replies.some((reply, at) => reply.author.kind === "user" && at < marker.at && at > marker.readUpTo)));
}

/** Whether one of the agent's record lines on `item` names another slot. */
function recordedForOtherSlot(item: Feedback, slot: string): boolean {
  return item.replies.some((reply) => {
    if (reply.author.kind !== "agent") return false;
    const match = SLOT_MARKER.exec(reply.text.split("\n", 1)[0]!.trim());
    return match !== null && match[3] !== slot;
  });
}

function findLast<T>(values: readonly T[], test: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) if (test(values[index]!)) return values[index];
  return undefined;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stateOf(item: Feedback, markers: readonly Marker[]): PickState {
  const { status } = item;
  const decision = findLast(markers, (marker) => marker.kind === "applied" || marker.kind === "not-applying");
  if (decision?.kind === "applied" && !LIVE_STATUSES.has(status)) return "applied";
  switch (status) {
    case "open":
      return pendingEventKeys(item).length > 0 ? "eligible" : "acknowledged";
    case "working":
      return "eligible";
    case "needs-info":
      return "waiting";
    case "archived":
      return "withdrawn";
    default:
      return "closed";
  }
}

/** A Rendering line with no counted Applied line and no put-back line after it. */
function isUnrecorded(markers: readonly Marker[]): boolean {
  const rendering = findLast(markers, (marker) => marker.kind === "rendering");
  return rendering !== undefined &&
    !markers.some((marker) => marker.at > rendering.at && (marker.kind === "applied" || marker.kind === "put-back"));
}

/**
 * The ordered pick history of `slot` on `pageUrls` from the store's items, and what to do next. Pure: the same items
 * give the same answer however often, and in whatever order, they are delivered.
 */
export function reconcileSlot(
  items: readonly Feedback[], slot: string, pageUrls: readonly string[], commentPicks: readonly CommentPick[] = [],
  readComments: readonly string[] = [],
): SlotPicks {
  const pages = new Set(pageUrls);
  const named = new Map(commentPicks.map((pick) => [pick.feedbackId, pick]));
  const read = new Set(readComments);
  const all = [...new Map(items.map((item) => [item.id, item])).values()]
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || compareIds(left.id, right.id));
  // A pick sent again in the same batch place (a retry, perhaps edited, perhaps without the choice) is replaced by the
  // newest copy there, pick or not.
  const placeOf = (item: Feedback) => (item.batchId !== undefined && item.batchIndex !== undefined ? `${item.batchId}\u0000${item.batchIndex}` : undefined);
  const newestOfPlace = new Map<string, string>();
  for (const item of all) {
    const place = placeOf(item);
    if (place !== undefined) newestOfPlace.set(place, item.id);
  }
  const events: PickEvent[] = [];
  const unrecordedIds = new Set<string>();
  const cleanupOf = new Map<string, CleanupStep>();
  const cleanupReplyOf = new Map<string, string>();
  const unread: string[] = [];
  for (const item of all) {
    if (!pages.has(item.pageUrl)) continue;
    const thread = threadOf(item, slot);
    // A comment is a pick when the agent names it, or once any of the agent's records names it for this slot.
    const recorded = findLast(thread.markers, (marker) => marker.variant !== undefined);
    const commentPick = item.kind === "comment" ? named.get(item.id) : undefined;
    const variant = item.kind === "choose_variant" ? (item.choice.slot === slot ? item.choice.variant : undefined)
      : commentPick?.variant ?? recorded?.variant;
    if (variant === undefined) {
      if (item.status === "open" && pendingEventKeys(item).length === 0) continue;
      const lastIsUser = item.replies.at(-1)?.author.kind === "user";
      // A comment read before is read again once a user reply in it is unanswered, whatever its status: the reply may
      // make it a pick. A comment the agent recorded as a pick of another slot is that slot's to read.
      if (item.kind === "comment" && !recordedForOtherSlot(item, slot) &&
        ((OPEN_STATUSES.has(item.status) && !read.has(item.id)) || lastIsUser)) unread.push(item.id);
      continue;
    }
    const markers = countedMarkers(item, thread, variant);
    const state = stateOf(item, markers);
    if (isUnrecorded(markers)) unrecordedIds.add(item.id);
    const progress = findLast(markers, (marker) => marker.kind === "applied" || marker.kind === "cleanup-asked" ||
      marker.kind === "cleaned-up");
    cleanupOf.set(item.id, progress?.kind === "applied" ? "ask"
      : progress?.kind === "cleanup-asked"
        ? (thread.unreadReplies.some((at) => at > progress.at) ? "answered" : "await")
        : null);
    if (cleanupOf.get(item.id) === "answered") {
      const newest = findLast(item.replies, (reply) => reply.author.kind === "user");
      if (newest !== undefined) cleanupReplyOf.set(item.id, newest.id);
    }
    const place = placeOf(item);
    const newest = place === undefined ? undefined : newestOfPlace.get(place);
    const replaced = newest !== undefined && newest !== item.id && state !== "applied" && state !== "acknowledged";
    const madeById = item.kind === "comment" ? commentPick?.replyId ?? recorded?.replyId : undefined;
    const madeBy = madeById === undefined ? undefined : item.replies.find((reply) => reply.id === madeById);
    events.push({
      feedbackId: item.id,
      source: item.kind,
      variant,
      pageUrl: item.pageUrl,
      status: item.status,
      createdAt: madeBy?.createdAt ?? item.createdAt,
      state: replaced ? "replaced" : state,
      marker: markers.at(-1)?.kind ?? null,
      userReplyPending: thread.unreadReplies.some((at) =>
        item.delivery?.[replyEventKey(item.replies[at]!.id)]?.acknowledgedAt === undefined),
      ...(replaced ? { replacedBy: newest } : {}),
    });
  }
  events.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || compareIds(left.feedbackId, right.feedbackId));
  const lastApplied = events.map((event) => event.state).lastIndexOf("applied");
  const live = (event: PickEvent) => event.state === "eligible" || event.state === "waiting";
  // Closed without being applied: live picks a later applied pick decided, and replaced copies still open.
  const superseded = events.filter((event, index) => (index < lastApplied && live(event)) ||
    (event.state === "replaced" && LIVE_STATUSES.has(event.status)))
    .map((event) => event.feedbackId);
  const after = events.slice(lastApplied + 1).filter(live);
  const next = after.at(-1) ?? null;
  const action: SlotAction = unread.length > 0 ? "read"
    : next === null ? (superseded.length > 0 ? "close" : "none")
      : next.userReplyPending ? "review" : next.state === "waiting" ? "clarify" : "apply";
  const appliedEvent = lastApplied === -1 ? undefined : events[lastApplied]!;
  return {
    slot,
    events,
    applied: appliedEvent?.variant ?? null,
    appliedBy: appliedEvent?.feedbackId ?? null,
    cleanup: appliedEvent === undefined ? null : cleanupOf.get(appliedEvent.feedbackId) ?? null,
    cleanupReply: appliedEvent === undefined ? null : cleanupReplyOf.get(appliedEvent.feedbackId) ?? null,
    next,
    fallback: after.slice(0, -1).map((event) => event.feedbackId),
    superseded,
    unrecorded: events.filter((event) => unrecordedIds.has(event.feedbackId)).map((event) => event.feedbackId).reverse(),
    unread,
    action,
  };
}
