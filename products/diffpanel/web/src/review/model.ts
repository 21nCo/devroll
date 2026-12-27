import { isDecisionItem, type ReviewDecision, type ReviewDecisionItem } from "diffpanel";
import type { DecisionChange, ReviewReply, StoredReview } from "../lib/api";
import type { DecisionKind } from "../lib/review";

export type ItemFilter = "all" | "open" | "decided" | "stale" | "reports";
/** The list's filter buttons in order; Reports shows only when the review has reports. */
export const FILTERS: readonly { id: ItemFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "decided", label: "Decided" },
  { id: "stale", label: "Stale" },
  { id: "reports", label: "Reports" },
];

/** What an item's status marker shows: its decision, or stale or open while undecided. */
export type ItemStatus = DecisionKind | "open" | "stale";

export interface DecisionControls {
  decision: ReviewDecision | undefined;
  stale?: boolean;
  /** The review is submitted, or decisions cannot be sent from this page. */
  locked: boolean;
  busy: boolean;
  error: string | null;
  /** The owner's unsaved comment for this item; null while the box shows the stored comment. */
  draft: string | null;
  /**
   * The action the draft started under: the decision's action when the owner began typing, null when the item
   * was undecided. Undefined while there is no draft.
   */
  draftAction?: string | null;
  ondraft: (text: string | null) => void;
  onchange: (change: DecisionChange) => void;
}

export interface ItemGroup {
  id: string;
  title: string;
  items: ReviewDecisionItem[];
}

/** The items that ask for a decision. Reports have their own list and receipts. */
export function decisionItems(review: StoredReview): ReviewDecisionItem[] {
  return review.request.items.filter(isDecisionItem);
}

export function decisionsByItem(review: StoredReview): Map<string, ReviewDecision> {
  return new Map(review.decisions.decisions.map((decision) => [decision.itemId, decision]));
}

export function itemStatus(itemId: string, decided: ReadonlyMap<string, ReviewDecision>, stale: ReadonlySet<string>): ItemStatus {
  return decided.get(itemId)?.kind ?? (stale.has(itemId) ? "stale" : "open");
}

/** Whether the filter shows this decision item. */
export function matchesFilter(filter: ItemFilter, itemId: string, decided: ReadonlyMap<string, ReviewDecision>, stale: ReadonlySet<string>): boolean {
  switch (filter) {
    case "all": return true;
    case "open": return !decided.has(itemId);
    case "decided": return decided.has(itemId);
    case "stale": return stale.has(itemId);
    case "reports": return false;
  }
}

/** Whether the filter shows the review's reports: the other filters are about decisions. */
export const showsReports = (filter: ItemFilter): boolean => filter === "all" || filter === "reports";

/** The number on each filter button. All, Open, Decided and Stale count decisions only. */
export function filterCounts(review: StoredReview): Record<ItemFilter, number> {
  const decided = decisionsByItem(review);
  const stale = new Set(review.decisions.stale);
  const counts: Record<ItemFilter, number> = { all: 0, open: 0, decided: 0, stale: 0, reports: 0 };
  counts.reports = review.request.items.filter((item) => item.type === "report").length;
  for (const item of decisionItems(review)) {
    for (const { id } of FILTERS) if (matchesFilter(id, item.id, decided, stale)) counts[id] += 1;
  }
  return counts;
}

/** How many decisions each report raised that are still undecided; a report with none has no entry. */
export function openDecisionsByReport(review: StoredReview): Map<string, number> {
  const decided = decisionsByItem(review);
  const open = new Map<string, number>();
  for (const { id, fromReport } of decisionItems(review)) {
    if (fromReport !== undefined && !decided.has(id)) open.set(fromReport, (open.get(fromReport) ?? 0) + 1);
  }
  return open;
}

/** The request's groups in order, with linked decisions following their reports' order in each group. */
export function groupItems(review: StoredReview): ItemGroup[] {
  const items = decisionItems(review);
  const rank = new Map(review.request.items.filter((item) => item.type === "report").map(({ id }, index) => [id, index]));
  const reportOrder = ({ fromReport }: ReviewDecisionItem) => (fromReport === undefined ? rank.size : rank.get(fromReport) ?? rank.size);
  return review.request.groups
    .map((group) => ({ ...group, items: items.filter((item) => item.group === group.id).sort((a, b) => reportOrder(a) - reportOrder(b)) }))
    .filter((group) => group.items.length > 0);
}

/** The list, the initial selection, Next undecided and the "N of M" position all follow the grouped order. */
export function decisionsInListOrder(review: StoredReview): ReviewDecisionItem[] {
  return groupItems(review).flatMap((group) => group.items);
}

/** Whether two comment texts say the same thing to the daemon: blank comments are all alike, others compare verbatim. */
export function sameComment(left: string, right: string): boolean {
  return !left.trim() && !right.trim() ? true : left === right;
}

export function actionLabel(item: ReviewDecisionItem, actionId: string): string {
  return item.actions.find((action) => action.id === actionId)?.label ?? actionId;
}

export type ThreadEntry =
  | { kind: "owner"; key: string; text: string; at: string; label: string }
  | { kind: "agent"; key: string; text: string; at: string };

/**
 * The item's conversation: the owner's decision comment first, then the agent's replies in time order. The
 * comment leads because a changed decision gets a new timestamp even when its comment is the one replied to.
 */
export function itemThread(itemId: string, decision: ReviewDecision | undefined, replies: readonly ReviewReply[]): ThreadEntry[] {
  const agent: ThreadEntry[] = replies
    .filter((reply) => reply.itemId === itemId)
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id - right.id)
    .map((reply) => ({ kind: "agent", key: `reply-${reply.id}`, text: reply.text, at: reply.createdAt }));
  return decision?.comment?.trim()
    ? [{ kind: "owner", key: "comment", text: decision.comment, at: decision.decidedAt, label: decision.label }, ...agent]
    : agent;
}

/** The first undecided item after `itemId`, wrapping round; null when every other item is decided. */
export function nextOpen(review: StoredReview, itemId: string): string | null {
  const decided = decisionsByItem(review);
  const ids = groupItems(review).flatMap((group) => group.items.map((item) => item.id));
  const at = ids.indexOf(itemId);
  for (let step = 1; step < ids.length; step += 1) {
    const id = ids[(at + step) % ids.length]!;
    if (!decided.has(id)) return id;
  }
  return null;
}
