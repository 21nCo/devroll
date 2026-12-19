import type { ReviewDecisionItem } from "diffpanel";
import { ApiError, type ReviewProgress, type StoredReview } from "../lib/api";
import type { DecisionKind } from "../lib/review";
import { decisionItems, decisionsByItem } from "../review/model";

export interface RestGroup {
  label: string;
  kind: DecisionKind;
  itemIds: string[];
}

/** What "Accept the rest as recommended" would do, worked out the way the daemon decides it. */
export interface RestPlan {
  /** Open items it decides with their recommended action. */
  itemIds: string[];
  /** Those items by the action they get, in the order the actions first appear. */
  groups: RestGroup[];
  /** Open stale items it leaves for the owner. */
  stale: ReviewDecisionItem[];
  /** Open items whose recommended action needs a comment, which it also leaves for the owner. */
  needComment: ReviewDecisionItem[];
}

export function restPlan(review: StoredReview): RestPlan {
  const decided = decisionsByItem(review);
  const staleIds = new Set(review.decisions.stale);
  const plan: RestPlan = { itemIds: [], groups: [], stale: [], needComment: [] };
  const byAction = new Map<string, RestGroup>();
  for (const item of decisionItems(review)) {
    if (decided.has(item.id)) continue;
    if (staleIds.has(item.id)) {
      plan.stale.push(item);
      continue;
    }
    if (item.comment.requiredFor.includes(item.recommended)) {
      plan.needComment.push(item);
      continue;
    }
    const action = item.actions.find((entry) => entry.id === item.recommended);
    if (!action) continue;
    const key = `${action.kind}\u0000${action.label}`;
    let group = byAction.get(key);
    if (!group) {
      group = { label: action.label, kind: action.kind, itemIds: [] };
      byAction.set(key, group);
      plan.groups.push(group);
    }
    group.itemIds.push(item.id);
    plan.itemIds.push(item.id);
  }
  return plan;
}

/** The review's undecided items, and its stale ones, in request order. */
export function openAndStale(review: StoredReview): { open: ReviewDecisionItem[]; stale: ReviewDecisionItem[] } {
  const items = new Map(decisionItems(review).map((item) => [item.id, item]));
  const pick = (ids: readonly string[]) => ids.flatMap((id) => items.get(id) ?? []);
  return { open: pick(review.decisions.open), stale: pick(review.decisions.stale) };
}

export interface SubmittedGroup {
  label: string;
  kind: DecisionKind;
  outcome: string;
  items: { id: string; title: string; viaRest: boolean; progress: ReviewProgress | undefined }[];
}

/** The decisions by the action chosen, each item with the agent's latest progress on it. */
export function submittedGroups(review: StoredReview): SubmittedGroup[] {
  const items = new Map(decisionItems(review).map((item) => [item.id, item]));
  const progress = new Map(review.progress.map((entry) => [entry.itemId, entry]));
  const groups = new Map<string, SubmittedGroup>();
  for (const decision of review.decisions.decisions) {
    const item = items.get(decision.itemId);
    if (!item) continue;
    const key = `${decision.kind}\u0000${decision.label}`;
    let group = groups.get(key);
    if (!group) {
      group = { label: decision.label, kind: decision.kind, outcome: decision.outcome, items: [] };
      groups.set(key, group);
    }
    group.items.push({ id: item.id, title: item.title, viaRest: decision.via === "accept-rest", progress: progress.get(item.id) });
  }
  return [...groups.values()];
}

export function progressLabel(progress: ReviewProgress): string {
  return progress.status === "applied" ? "Applied" : "Working";
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Daemon answers that mean the review changed under the page. */
const CONFLICTS = new Set(["invalid_revision", "revision_conflict", "review_submitted", "review_open", "already_decided", "not_decided"]);

export function changeFailure(failure: unknown): { conflict: boolean; message: string } {
  const conflict = failure instanceof ApiError && failure.code !== null && CONFLICTS.has(failure.code);
  return {
    conflict,
    message: conflict
      ? "The review changed before this was saved. It is loading again; check it and try again."
      : `Could not save: ${failure instanceof Error ? failure.message : String(failure)}`,
  };
}
