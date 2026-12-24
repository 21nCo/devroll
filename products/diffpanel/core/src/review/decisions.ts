import { z } from "zod";
import { text as nonBlankText, timestamp } from "./fields.js";
import {
  applyReportReceipt, carryReportReceipts, reportReceiptSchema, reportReceiptsForRequest,
  type ReportReceipt, type ReportReceiptEvent, type ReportReceiptOperation,
} from "./report-receipts.js";
import { canonicalReviewJson, isDecisionItem, type ReviewDecisionItem, type ReviewRequest } from "./request.js";

export { reportReceiptsForRequest, type ReportReceipt, type ReportReceiptEvent, type ReportReceiptOperation };

const snapshot = z.string().regex(/^[a-f0-9]{64}$/);
const decisionSchema = z.strictObject({
  itemId: nonBlankText,
  actionId: nonBlankText,
  kind: z.enum(["accept", "reject", "later", "custom"]),
  label: nonBlankText,
  outcome: nonBlankText,
  comment: z.string().nullable(),
  decidedAt: timestamp,
  via: z.enum(["item", "accept-rest"]),
  basis: z.enum(["current", "stale"]),
});

export const reviewDecisionsSchema = z.strictObject({
  schema: z.literal("diffpanel.decisions/1"),
  reviewId: nonBlankText,
  revision: z.number().int().positive(),
  snapshot,
  state: z.enum(["open", "submitted"]),
  submittedAt: timestamp.nullable(),
  decisions: z.array(decisionSchema),
  open: z.array(z.string()),
  stale: z.array(z.string()),
  summary: z.string(),
  reports: z.array(reportReceiptSchema).min(1).optional(),
}).refine(({ state, submittedAt }) => (state === "submitted") === (submittedAt !== null), {
  path: ["submittedAt"],
  message: "Submitted reviews require a timestamp. Open reviews require null.",
}).superRefine(({ decisions, open, reports }, ctx) => {
  const decidedIds = new Set<string>();
  for (const [index, { itemId }] of decisions.entries()) {
    if (decidedIds.has(itemId)) {
      ctx.addIssue({ code: "custom", path: ["decisions", index, "itemId"], message: "Duplicate decision for this item" });
    }
    decidedIds.add(itemId);
  }
  for (const [index, itemId] of open.entries()) {
    if (decidedIds.has(itemId)) {
      ctx.addIssue({ code: "custom", path: ["open", index], message: "A decided item cannot be open" });
    }
  }
  const reportIds = new Set<string>();
  for (const [index, { itemId }] of (reports ?? []).entries()) {
    if (reportIds.has(itemId) || decidedIds.has(itemId) || open.includes(itemId)) {
      ctx.addIssue({ code: "custom", path: ["reports", index, "itemId"], message: "Item already has a record" });
    }
    reportIds.add(itemId);
  }
});

export type ReviewDecision = z.infer<typeof decisionSchema>;
export type ReviewDecisions = z.infer<typeof reviewDecisionsSchema>;

/** A decision as the owner confirmed it: a changed action or a re-decided item has a new time. */
export type ConfirmedDecision = Pick<ReviewDecision, "itemId" | "actionId" | "decidedAt">;

type ItemDecision = { itemId: string; actionId: string; comment?: string; decidedAt: string };

type DecisionOperation = (
  | ({ type: "decide" } & ItemDecision)
  | ({ type: "change" } & ItemDecision)
  | { type: "clear"; itemId: string }
  | {
      type: "accept-rest";
      decidedAt: string;
      /** The open items the owner confirmed. Refused with "plan-changed" when the items it would decide differ now. */
      confirmedItemIds?: readonly string[];
    }
  | {
      type: "submit";
      submittedAt: string;
      /** The decisions the owner confirmed. Refused when the review's decisions differ now, or none remain. */
      confirmedDecisions?: readonly ConfirmedDecision[];
    }
  | { type: "reopen" }
  /**
   * Store the freshness the caller checked, with no other change. A Submit that finds items the owner has not seen
   * stale ends here, so it carries the decisions the owner confirmed and is refused the same way.
   */
  | { type: "recheck"; confirmedDecisions?: readonly ConfirmedDecision[] }
  | { type: "carry-over"; request: ReviewRequest; snapshot: string }
) & {
  /** Freshness checked by the caller for the resulting revision. Omit to retain the last known status. */
  staleItemIds?: readonly string[];
  /** Freshness results merged into the stored stale list, so a concurrent check's marks survive. */
  freshness?: { stale: readonly string[]; current: readonly string[] };
};

export type ReviewDecisionOperation = DecisionOperation | ReportReceiptOperation;

type Rejection =
  | "request-mismatch"
  | "review-submitted"
  | "review-open"
  | "unknown-item"
  | "unknown-attention-line"
  | "invalid-comment"
  | "already-decided"
  | "not-decided"
  | "unknown-action"
  | "comment-required"
  | "invalid-timestamp"
  | "invalid-revision"
  | "invalid-snapshot"
  | "plan-changed"
  | "decisions-changed"
  | "no-decisions";

export type ReviewDecisionResult =
  | { ok: true; decisions: ReviewDecisions; clearedItemIds: string[]; reportEvent?: ReportReceiptEvent }
  | { ok: false; reason: Rejection };

type ReviewState = Pick<ReviewDecisions, "snapshot" | "state" | "submittedAt">;

function buildDecisions(
  request: ReviewRequest,
  review: ReviewState,
  byItem: ReadonlyMap<string, ReviewDecision>,
  staleIds: ReadonlySet<string>,
  receipts?: readonly ReportReceipt[],
): ReviewDecisions {
  const decisions: ReviewDecision[] = [];
  const open: string[] = [];
  const stale: string[] = [];
  const counts = new Map<string, number>();

  const items = request.items.filter(isDecisionItem);
  for (const { id } of items) {
    if (staleIds.has(id)) stale.push(id);
    const decision = byItem.get(id);
    if (decision) {
      decisions.push(decision);
      const label = decision.label.toLowerCase();
      counts.set(label, (counts.get(label) ?? 0) + 1);
    } else {
      open.push(id);
    }
  }

  const labels = [...counts].map(([label, count]) => `${count} ${label}`).join(", ");
  const decided = `${decisions.length} of ${items.length} decided`;
  const breakdown = labels ? `: ${labels}` : "";
  const remaining = open.length ? `; ${open.length} still open` : "";
  const reports = reportReceiptsForRequest(request, receipts);
  return {
    schema: "diffpanel.decisions/1",
    reviewId: request.reviewId,
    revision: request.revision,
    snapshot: review.snapshot,
    state: review.state,
    submittedAt: review.submittedAt,
    decisions,
    open,
    stale,
    summary: `${decided}${breakdown}${remaining}.`,
    ...(reports.length ? { reports } : {}),
  };
}

/** Start an open review from a validated request and its published snapshot hash. */
export function createReviewDecisions(
  request: ReviewRequest,
  publishedSnapshot: string,
  staleItemIds: readonly string[] = [],
): ReviewDecisions {
  return buildDecisions(request, {
    snapshot: snapshot.parse(publishedSnapshot),
    state: "open",
    submittedAt: null,
  }, new Map(), new Set(staleItemIds));
}

function recordDecision(
  itemId: string,
  action: ReviewDecisionItem["actions"][number],
  decidedAt: string,
  via: ReviewDecision["via"],
  basis: ReviewDecision["basis"],
  comment: string | null,
): ReviewDecision {
  return {
    itemId,
    actionId: action.id,
    kind: action.kind,
    label: action.label,
    outcome: action.outcome,
    comment,
    decidedAt,
    via,
    basis,
  };
}

function carryOver(
  request: ReviewRequest,
  decisions: ReviewDecisions,
  operation: Extract<ReviewDecisionOperation, { type: "carry-over" }>,
  staleIds: ReadonlySet<string>,
): ReviewDecisionResult {
  const next = operation.request;
  if (next.reviewId !== request.reviewId || next.revision <= request.revision) {
    return { ok: false, reason: "invalid-revision" };
  }
  if (!snapshot.safeParse(operation.snapshot).success) return { ok: false, reason: "invalid-snapshot" };

  const previousItems = new Map(request.items.filter(isDecisionItem).map((item) => [item.id, item]));
  const nextItems = new Map(next.items.filter(isDecisionItem).map((item) => [item.id, item]));
  const carried = new Map<string, ReviewDecision>();
  const clearedItemIds: string[] = [];
  for (const decision of decisions.decisions) {
    const previous = previousItems.get(decision.itemId);
    const item = nextItems.get(decision.itemId);
    if (previous && item?.actions.some(({ id }) => id === decision.actionId) &&
        canonicalReviewJson({ ...previous, type: undefined }) === canonicalReviewJson({ ...item, type: undefined })) {
      carried.set(decision.itemId, decision);
    } else {
      clearedItemIds.push(decision.itemId);
    }
  }
  return {
    ok: true,
    decisions: buildDecisions(
      next, { ...decisions, snapshot: operation.snapshot }, carried, staleIds,
      carryReportReceipts(request, next, decisions.reports),
    ),
    clearedItemIds,
  };
}

function sameSet(confirmed: readonly string[], current: readonly string[]): boolean {
  const ids = new Set(confirmed);
  return ids.size === confirmed.length && ids.size === current.length && current.every((id) => ids.has(id));
}

/** Why the decisions the owner confirmed no longer match the review's, or null when they match. */
function unconfirmed(
  confirmed: readonly ConfirmedDecision[], current: readonly ReviewDecision[],
): "no-decisions" | "decisions-changed" | null {
  if (!current.length) return "no-decisions";
  const key = ({ itemId, actionId, decidedAt }: ConfirmedDecision) => JSON.stringify([itemId, actionId, decidedAt]);
  const keys = new Set(confirmed.map(key));
  return keys.size === confirmed.length && keys.size === current.length && current.every((decision) => keys.has(key(decision)))
    ? null : "decisions-changed";
}

/**
 * Apply an operation to decisions for the given validated request without mutating either input.
 * The caller authorizes the operation and serializes writes against the current revision.
 */
export function reduceReviewDecisions(
  request: ReviewRequest,
  decisions: ReviewDecisions,
  operation: ReviewDecisionOperation,
): ReviewDecisionResult {
  if (request.reviewId !== decisions.reviewId || request.revision !== decisions.revision) {
    return { ok: false, reason: "request-mismatch" };
  }
  if (decisions.state === "submitted" && operation.type !== "reopen" && operation.type !== "read-report") {
    return { ok: false, reason: "review-submitted" };
  }
  switch (operation.type) {
    case "read-report":
    case "acknowledge-report":
    case "unacknowledge-report":
    case "ask-decision":
    case "withdraw-decision-ask": {
      const result = applyReportReceipt(request, decisions.reports, operation);
      if (!result.ok) return result;
      const receipts = (decisions.reports ?? []).filter(({ itemId }) => itemId !== operation.itemId);
      return {
        ok: true,
        decisions: { ...decisions, reports: reportReceiptsForRequest(request, [...receipts, result.receipt]) },
        clearedItemIds: [],
        ...(result.event ? { reportEvent: result.event } : {}),
      };
    }
  }

  const staleIds = new Set(operation.staleItemIds ?? decisions.stale);
  if (operation.freshness) {
    for (const id of operation.freshness.current) staleIds.delete(id);
    for (const id of operation.freshness.stale) staleIds.add(id);
  }
  if (operation.type === "carry-over") return carryOver(request, decisions, operation, staleIds);

  const byItem = new Map(decisions.decisions.map((decision) => [decision.itemId, decision]));
  let review: ReviewState = decisions;

  switch (operation.type) {
    case "decide":
    case "change":
    case "clear": {
      const item = request.items.filter(isDecisionItem).find(({ id }) => id === operation.itemId);
      if (!item) return { ok: false, reason: "unknown-item" };
      if (operation.type === "decide") {
        if (byItem.has(item.id)) return { ok: false, reason: "already-decided" };
      } else if (!byItem.has(item.id)) {
        return { ok: false, reason: "not-decided" };
      }
      if (operation.type === "clear") {
        byItem.delete(item.id);
        break;
      }

      const action = item.actions.find(({ id }) => id === operation.actionId);
      if (!action) return { ok: false, reason: "unknown-action" };
      const comment = operation.comment?.trim() ? operation.comment : null;
      if (comment === null && item.comment.requiredFor.includes(action.id)) {
        return { ok: false, reason: "comment-required" };
      }
      if (!timestamp.safeParse(operation.decidedAt).success) return { ok: false, reason: "invalid-timestamp" };
      const basis = staleIds.has(item.id) ? "stale" : "current";
      byItem.set(item.id, recordDecision(item.id, action, operation.decidedAt, "item", basis, comment));
      break;
    }
    case "accept-rest": {
      if (!timestamp.safeParse(operation.decidedAt).success) return { ok: false, reason: "invalid-timestamp" };
      const plan: [ReviewDecisionItem, ReviewDecisionItem["actions"][number]][] = [];
      for (const item of request.items.filter(isDecisionItem)) {
        if (byItem.has(item.id) || staleIds.has(item.id) ||
            item.comment.requiredFor.includes(item.recommended)) continue;
        const action = item.actions.find(({ id }) => id === item.recommended);
        if (action) plan.push([item, action]);
      }
      if (operation.confirmedItemIds && !sameSet(operation.confirmedItemIds, plan.map(([item]) => item.id))) {
        return { ok: false, reason: "plan-changed" };
      }
      for (const [item, action] of plan) {
        byItem.set(item.id, recordDecision(item.id, action, operation.decidedAt, "accept-rest", "current", null));
      }
      break;
    }
    case "submit":
      if (!timestamp.safeParse(operation.submittedAt).success) return { ok: false, reason: "invalid-timestamp" };
      if (operation.confirmedDecisions) {
        const refused = unconfirmed(operation.confirmedDecisions, decisions.decisions);
        if (refused) return { ok: false, reason: refused };
      }
      review = { ...review, state: "submitted", submittedAt: operation.submittedAt };
      break;
    case "recheck":
      if (operation.confirmedDecisions) {
        const refused = unconfirmed(operation.confirmedDecisions, decisions.decisions);
        if (refused) return { ok: false, reason: refused };
      }
      break;
    case "reopen":
      if (decisions.state === "open") return { ok: false, reason: "review-open" };
      review = { ...review, state: "open", submittedAt: null };
      break;
  }
  return {
    ok: true,
    decisions: buildDecisions(request, review, byItem, staleIds, decisions.reports),
    clearedItemIds: [],
  };
}
