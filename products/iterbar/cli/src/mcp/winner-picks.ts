import type { Feedback, FeedbackStatus } from "@iterbar/core";

/**
 * Where a pick stands in its slot's history:
 * - `eligible`: open or working, and not yet decided;
 * - `waiting`: needs-info, waiting for the user to clarify;
 * - `applied`: the agent recorded it applied (see {@link markerLine});
 * - `closed`: done or resolved without that record: declined, decided by a later pick, or marked done by the user;
 * - `withdrawn`: archived by the user before it was recorded applied;
 * - `replaced`: an earlier copy of a pick the user sent again in the same batch place.
 */
export type PickState = "eligible" | "waiting" | "applied" | "closed" | "withdrawn" | "replaced";

/** What the agent does next for a slot. */
export type SlotAction =
  /** Read the `unread` comments first: any of them may be a pick for this slot. */
  | "read"
  /** Apply `next`. */
  | "apply"
  /** `next`'s thread ends with a user reply: read it first (a decline, a correction, or a question). */
  | "review"
  /** `next` waits for the user (needs-info): change no code. */
  | "clarify"
  /** Close the `superseded` picks; nothing is left to apply. */
  | "close"
  /** Nothing to do for this slot. */
  | "none";

/**
 * The agent's record on a pick's thread, from the first line of its replies:
 * - `rendering`: it is about to change the render to the variant (the reply names what rendered before);
 * - `applied`: it recorded the pick applied;
 * - `not-applied`: it ended the pick, or put back its render edit, without applying it;
 * - `cleaned-up`: it deleted the discarded variants' code after the pick was applied.
 */
export type MarkerKind = "rendering" | "applied" | "not-applied" | "cleaned-up";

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
  /** The thread's newest reply is the user's: someone has to read it before the pick is acted on. */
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
  /** The newest applied pick's applied marker is posted and its clean-up is not yet recorded. */
  readonly cleanupPending: boolean;
  /** The pick to act on: the newest eligible or waiting pick after the newest applied one. */
  readonly next: PickEvent | null;
  /** Older eligible or waiting picks after the newest applied one: they stay in order, behind `next`. */
  readonly fallback: readonly string[];
  /**
   * Picks to close without applying: eligible or waiting ones older than the newest applied pick, which a later pick
   * decided, and replaced copies that are still open, working or needs-info.
   */
  readonly superseded: readonly string[];
  /** Picks, newest first, whose newest record is a render edit that was never recorded applied or put back. */
  readonly unrecorded: readonly string[];
  /**
   * Comments on the slot's pages to read before acting: open or working ones in neither `commentPicks` nor
   * `readComments`, and open, working or needs-info ones (not picks) whose newest reply is the user's.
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
   * agent's Rendering and Applied lines name it, so a later session keeps that order without it.
   */
  readonly replyId?: string;
}

/**
 * The first line of the agent's reply that records `kind` for a pick of `variant` in `slot`; `replyId` is the user
 * reply that made a comment the pick, so the pick keeps its place in the history in a later session.
 */
export function markerLine(kind: "rendering" | "applied", variant: string, slot: string, replyId?: string): string {
  const from = replyId === undefined ? "" : ` from reply \`${replyId}\``;
  return `${kind === "rendering" ? "Rendering" : "Applied"} variant \`${variant}\` of slot \`${slot}\`${from}.`;
}

export const NOT_APPLIED_MARKER = "Not applied.";
export const CLEANED_UP_MARKER = "Cleaned up.";

const SLOT_MARKER = /^(Rendering|Applied) variant `([^`]+)` of slot `([^`]+)`(?: from reply `([^`]+)`)?\.$/;
const OPEN_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["open", "working"]);
const LIVE_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["open", "working", "needs-info"]);

interface Marker {
  readonly kind: MarkerKind;
  readonly variant?: string;
  readonly replyId?: string;
}

/** The agent's records on a thread for `slot`, oldest first. */
function markersOf(item: Feedback, slot: string): Marker[] {
  const markers: Marker[] = [];
  for (const reply of item.replies) {
    if (reply.author.kind !== "agent") continue;
    const line = reply.text.split("\n", 1)[0]!.trim();
    const match = SLOT_MARKER.exec(line);
    if (match) {
      if (match[3] === slot) {
        markers.push({ kind: match[1] === "Rendering" ? "rendering" : "applied", variant: match[2]!, ...(match[4] ? { replyId: match[4] } : {}) });
      }
    } else if (line === NOT_APPLIED_MARKER) {
      markers.push({ kind: "not-applied" });
    } else if (line === CLEANED_UP_MARKER) {
      markers.push({ kind: "cleaned-up" });
    }
  }
  return markers;
}

function findLast<T>(values: readonly T[], test: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) if (test(values[index]!)) return values[index];
  return undefined;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stateOf(status: FeedbackStatus, decision: Marker | undefined, variant: string): PickState {
  // Only the Applied line, posted after `done` succeeded and its replies were checked, records a pick applied.
  if (decision?.kind === "applied" && decision.variant === variant && !LIVE_STATUSES.has(status)) return "applied";
  switch (status) {
    case "open":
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
  const unread: string[] = [];
  for (const item of all) {
    if (!pages.has(item.pageUrl)) continue;
    const markers = markersOf(item, slot);
    // A comment is a pick when the agent names it, or once the agent recorded a render of it for this slot.
    const recorded = findLast(markers, (marker) => marker.variant !== undefined);
    const recordedVariant = recorded?.variant;
    const commentPick = item.kind === "comment" ? named.get(item.id) : undefined;
    const variant = item.kind === "choose_variant" ? (item.choice.slot === slot ? item.choice.variant : undefined)
      : commentPick?.variant ?? recordedVariant;
    if (variant === undefined) {
      const userReplyPending = item.replies.at(-1)?.author.kind === "user";
      // A comment read before is read again once a user reply in it is unanswered: the reply may make it a pick.
      if (item.kind === "comment" && ((OPEN_STATUSES.has(item.status) && !read.has(item.id)) ||
        (LIVE_STATUSES.has(item.status) && userReplyPending))) unread.push(item.id);
      continue;
    }
    const decision = findLast(markers, (marker) => marker.kind !== "cleaned-up");
    const state = stateOf(item.status, decision, variant);
    const place = placeOf(item);
    const newest = place === undefined ? undefined : newestOfPlace.get(place);
    const replaced = newest !== undefined && newest !== item.id && state !== "applied";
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
      userReplyPending: item.replies.at(-1)?.author.kind === "user",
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
    cleanupPending: appliedEvent?.marker === "applied",
    next,
    fallback: after.slice(0, -1).map((event) => event.feedbackId),
    superseded,
    unrecorded: events.filter((event) => event.marker === "rendering" && event.state !== "applied")
      .map((event) => event.feedbackId).reverse(),
    unread,
    action,
  };
}
