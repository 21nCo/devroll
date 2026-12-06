import type { Feedback, FeedbackStatus } from "@iterbar/core";

/**
 * Where a pick stands in its slot's history:
 * - `eligible`: open or working, and not yet decided;
 * - `waiting`: needs-info, waiting for the user to clarify;
 * - `applied`: closed (done, resolved or archived) after the agent recorded it applied (see {@link appliedMarker});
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

export interface PickEvent {
  readonly feedbackId: string;
  /** `choose_variant` for the bar's pick, `comment` for a comment the agent named as a clear pick. */
  readonly source: "choose_variant" | "comment";
  readonly variant: string;
  readonly pageUrl: string;
  readonly status: FeedbackStatus;
  readonly createdAt: string;
  readonly state: PickState;
  /** The thread's newest reply is the user's: someone has to read it before the pick is acted on. */
  readonly userReplyPending: boolean;
  /** For a `replaced` pick, the copy that replaced it. */
  readonly replacedBy?: string;
}

export interface SlotPicks {
  readonly slot: string;
  /** Every pick for the slot, oldest first: by creation time, then id, so ties and repeated delivery keep one order. */
  readonly events: readonly PickEvent[];
  /** The variant of the newest applied pick, which the slot should render; null before any pick was applied. */
  readonly applied: string | null;
  /** The newest applied pick's id; null before any pick was applied. */
  readonly appliedBy: string | null;
  /** The pick to act on: the newest eligible or waiting pick after the newest applied one. */
  readonly next: PickEvent | null;
  /** Older eligible or waiting picks after the newest applied one: they stay in order, behind `next`. */
  readonly fallback: readonly string[];
  /**
   * Picks to close without applying: eligible or waiting ones older than the newest applied pick, which a later pick
   * decided, and replaced copies that are still open, working or needs-info.
   */
  readonly superseded: readonly string[];
  /** Open or working comments on the slot's pages that are in neither `commentPicks` nor `readComments`. */
  readonly unread: readonly string[];
  readonly action: SlotAction;
}

/** A comment the agent read as a pick of exactly one variant for the slot. */
export interface CommentPick {
  readonly feedbackId: string;
  readonly variant: string;
}

/** The first line of the agent's reply that records a pick applied. */
export function appliedMarker(variant: string): string {
  return `Applied variant \`${variant}\`.`;
}

/** The first line of the agent's reply that records a pick ended without being applied. */
export const NOT_APPLIED_MARKER = "Not applied.";

const CLOSED_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["done", "resolved", "archived"]);
const OPEN_STATUSES: ReadonlySet<FeedbackStatus> = new Set(["open", "working"]);

function compareItems(left: Feedback, right: Feedback): number {
  return Date.parse(left.createdAt) - Date.parse(right.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/** Whether the agent's newest marker on the thread records `variant` applied. */
function recordedApplied(item: Feedback, variant: string): boolean {
  const applied = appliedMarker(variant);
  for (const reply of [...item.replies].reverse()) {
    if (reply.author.kind !== "agent") continue;
    const firstLine = reply.text.split("\n", 1)[0]!.trim();
    if (firstLine === applied) return true;
    if (firstLine === NOT_APPLIED_MARKER || firstLine.startsWith("Applied variant `")) return false;
  }
  return false;
}

function stateOf(item: Feedback, variant: string): PickState {
  if (CLOSED_STATUSES.has(item.status) && recordedApplied(item, variant)) return "applied";
  switch (item.status) {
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
  const comments = new Map(commentPicks.map((pick) => [pick.feedbackId, pick.variant]));
  const read = new Set(readComments);
  const all = [...new Map(items.map((item) => [item.id, item])).values()].sort(compareItems);
  const onPages = all.filter((item) => pages.has(item.pageUrl));
  const picks = onPages.filter((item) => (item.kind === "choose_variant" ? item.choice.slot === slot : comments.has(item.id)));
  const unread = onPages.filter((item) => item.kind === "comment" && OPEN_STATUSES.has(item.status) &&
    !comments.has(item.id) && !read.has(item.id)).map((item) => item.id);
  // A pick sent again in the same batch place (a retry, perhaps edited, perhaps without the choice) is replaced by the
  // newest copy there, pick or not.
  const placeOf = (item: Feedback) => (item.batchId !== undefined && item.batchIndex !== undefined ? `${item.batchId}\u0000${item.batchIndex}` : undefined);
  const newestOfPlace = new Map<string, string>();
  for (const item of all) {
    const place = placeOf(item);
    if (place !== undefined) newestOfPlace.set(place, item.id);
  }
  const events: PickEvent[] = picks.map((item) => {
    const variant = item.kind === "choose_variant" ? item.choice.variant : comments.get(item.id)!;
    const state = stateOf(item, variant);
    const place = placeOf(item);
    const newest = place === undefined ? undefined : newestOfPlace.get(place);
    const replaced = newest !== undefined && newest !== item.id && state !== "applied";
    return {
      feedbackId: item.id,
      source: item.kind,
      variant,
      pageUrl: item.pageUrl,
      status: item.status,
      createdAt: item.createdAt,
      state: replaced ? "replaced" : state,
      userReplyPending: item.replies.at(-1)?.author.kind === "user",
      ...(replaced ? { replacedBy: newest } : {}),
    };
  });
  const lastApplied = events.map((event) => event.state).lastIndexOf("applied");
  const live = (event: PickEvent) => event.state === "eligible" || event.state === "waiting";
  // Closed without being applied: live picks a later applied pick decided, and replaced copies still open.
  const superseded = events.filter((event, index) => (index < lastApplied && live(event)) ||
    (event.state === "replaced" && (event.status === "open" || event.status === "working" || event.status === "needs-info")))
    .map((event) => event.feedbackId);
  const after = events.slice(lastApplied + 1).filter(live);
  const next = after.at(-1) ?? null;
  const action: SlotAction = unread.length > 0 ? "read"
    : next === null ? (superseded.length > 0 ? "close" : "none")
      : next.userReplyPending ? "review" : next.state === "waiting" ? "clarify" : "apply";
  return {
    slot,
    events,
    applied: lastApplied === -1 ? null : events[lastApplied]!.variant,
    appliedBy: lastApplied === -1 ? null : events[lastApplied]!.feedbackId,
    next,
    fallback: after.slice(0, -1).map((event) => event.feedbackId),
    superseded,
    unread,
    action,
  };
}
