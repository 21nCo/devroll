import { describe, expect, it } from "vitest";
import {
  createReviewDecisions,
  reduceReviewDecisions,
  reviewDecisionsSchema,
  type ReviewDecisionItem,
  type ReviewDecisionOperation,
  type ReviewDecisions,
  type ReviewRequest,
  type ReviewRequestItem,
} from "../index.js";

const time = "2026-01-01T00:00:00Z";
const later = "2026-01-01T00:01:00Z";
const snapshot = "a".repeat(64);
const nextSnapshot = "b".repeat(64);

function item(id: string, overrides: Partial<ReviewDecisionItem> = {}): ReviewDecisionItem {
  return {
    id,
    title: id,
    group: "changes",
    summary: "Review the proposed change.",
    actions: [
      { id: "accept", kind: "accept", label: "Accept", outcome: "Apply the change." },
      { id: "split", kind: "custom", label: "Split", outcome: "Plan separate changes." },
    ],
    recommended: "accept",
    recommendationReason: "The change is ready.",
    comment: { requiredFor: ["split"] },
    basis: [],
    ...overrides,
  };
}

function request(...items: ReviewRequestItem[]): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId: "test-review",
    revision: 1,
    title: "Example review",
    ask: "Choose the changes to apply.",
    requestedBy: { agent: "Test agent" },
    createdAt: time,
    groups: [{ id: "changes", title: "Changes" }],
    items,
  };
}

function decide(itemId: string, actionId = "accept"): Extract<ReviewDecisionOperation, { type: "decide" }> {
  return { type: "decide", itemId, actionId, decidedAt: time };
}

function apply(input: ReviewRequest, state: ReviewDecisions, operation: ReviewDecisionOperation) {
  const result = reduceReviewDecisions(input, state, operation);
  if (!result.ok) throw new Error(`Expected ${operation.type} to succeed, got ${result.reason}`);
  return result;
}

function recorded(input: ReviewRequest, ...ids: string[]): ReviewDecisions {
  return ids.reduce((state, id) => apply(input, state, decide(id)).decisions, createReviewDecisions(input, snapshot));
}

describe("diffpanel.decisions/1", () => {
  it("exports the wire shape and records the complete selected action on a stale item", () => {
    const input = request(item("reader"));
    const initial = createReviewDecisions(input, snapshot);
    const { decisions } = apply(input, initial, {
      ...decide("reader", "split"),
      comment: "  Keep the two releases separate.  ",
      staleItemIds: ["reader", "reader", "missing"],
    });
    const wire: unknown = JSON.parse(JSON.stringify(decisions));
    expect(reviewDecisionsSchema.parse(wire)).toEqual({
      schema: "diffpanel.decisions/1",
      reviewId: input.reviewId,
      revision: 1,
      snapshot,
      state: "open",
      submittedAt: null,
      decisions: [{
        itemId: "reader",
        actionId: "split",
        kind: "custom",
        label: "Split",
        outcome: "Plan separate changes.",
        comment: "  Keep the two releases separate.  ",
        decidedAt: time,
        via: "item",
        basis: "stale",
      }],
      open: [],
      stale: ["reader"],
      summary: "1 of 1 decided: 1 split.",
    });
    expect(initial).toMatchObject({ decisions: [], open: ["reader"], stale: [] });
  });

  it.each([
    { name: "an open review with a submission timestamp", patch: () => ({ submittedAt: time }) },
    { name: "a submitted review without a submission timestamp", patch: () => ({ state: "submitted" }) },
    { name: "a blank review ID", patch: () => ({ reviewId: "" }) },
    ...["itemId", "actionId", "label", "outcome"].map((field) => ({
      name: `a blank decision ${field}`,
      patch: (review: ReviewDecisions) => ({
        decisions: review.decisions.map((decision) => ({ ...decision, [field]: " \t" })),
      }),
    })),
    {
      name: "duplicate decisions",
      patch: (review: ReviewDecisions) => ({ decisions: [...review.decisions, ...review.decisions] }),
    },
    { name: "an item both decided and open", patch: () => ({ open: ["reader"] }) },
  ])("rejects $name", ({ patch }) => {
    const review = recorded(request(item("reader")), "reader");
    expect(reviewDecisionsSchema.safeParse({ ...review, ...patch(review) }).success).toBe(false);
  });

  it.each([
    { type: "decide", comment: undefined },
    { type: "decide", comment: "" },
    { type: "change", comment: " \n\t " },
  ] as const)("requires a non-blank comment to $type with the Split action ($comment)", ({ type, comment }) => {
    const input = request(item("reader"));
    const state = type === "decide" ? recorded(input) : recorded(input, "reader");
    const operation = { ...decide("reader", "split"), type };
    if (comment !== undefined) Object.assign(operation, { comment });
    expect(reduceReviewDecisions(input, state, operation)).toEqual({ ok: false, reason: "comment-required" });
  });

  it.each([
    { operation: decide("unknown"), existing: false, reason: "unknown-item" },
    { operation: decide("reader", "unknown"), existing: false, reason: "unknown-action" },
    { operation: decide("reader"), existing: true, reason: "already-decided" },
    { operation: { ...decide("reader"), type: "change" }, existing: false, reason: "not-decided" },
    { operation: { type: "clear", itemId: "reader" }, existing: false, reason: "not-decided" },
    { operation: { ...decide("reader"), decidedAt: "yesterday" }, existing: false, reason: "invalid-timestamp" },
    { operation: { type: "submit", submittedAt: "" }, existing: false, reason: "invalid-timestamp" },
    { operation: { type: "reopen" }, existing: false, reason: "review-open" },
  ] as const)("rejects $type operations with $reason", ({ operation, existing, reason }) => {
    const input = request(item("reader"));
    const state = recorded(input, ...(existing ? ["reader"] : []));
    expect(reduceReviewDecisions(input, state, operation)).toEqual({ ok: false, reason });
  });

  it("changes a decision in place and then clears it back to open", () => {
    const input = request(item("reader"));
    const previous = recorded(input, "reader");
    Object.freeze(previous.decisions[0]);
    Object.freeze(previous.decisions);
    Object.freeze(previous);
    const { decisions: changed } = apply(input, previous, {
      ...decide("reader", "split"),
      type: "change",
      comment: "Separate the reader and migration.",
      decidedAt: later,
    });
    expect(changed.decisions).toMatchObject([{
      itemId: "reader",
      actionId: "split",
      comment: "Separate the reader and migration.",
      decidedAt: later,
    }]);
    expect(previous.decisions[0]?.actionId).toBe("accept");
    const { decisions: cleared } = apply(input, changed, { type: "clear", itemId: "reader" });
    expect(cleared).toMatchObject({ decisions: [], open: ["reader"], summary: "0 of 1 decided; 1 still open." });
  });

  it("applies only eligible recommendations and leaves existing decisions intact on repeated Accept the rest", () => {
    const input = request(
      item("existing"),
      item("stale"),
      item("eligible"),
      item("custom", { recommended: "split", comment: { requiredFor: [] } }),
      item("needs-comment", { recommended: "split" }),
    );
    const { decisions: previous } = apply(input, recorded(input), {
      ...decide("existing", "split"),
      comment: "Keep this choice.",
    });
    const operation = { type: "accept-rest", decidedAt: later, staleItemIds: ["stale"] } as const;
    const { decisions } = apply(input, previous, operation);
    expect(decisions).toMatchObject({
      decisions: [
        previous.decisions[0],
        { itemId: "eligible", actionId: "accept", via: "accept-rest", basis: "current", decidedAt: later, comment: null },
        { itemId: "custom", actionId: "split", via: "accept-rest", basis: "current" },
      ],
      open: ["stale", "needs-comment"],
      stale: ["stale"],
      summary: "3 of 5 decided: 2 split, 1 accept; 2 still open.",
    });
    expect(decisions.decisions[0]).toEqual(previous.decisions[0]);
    expect(apply(input, decisions, { type: "accept-rest", decidedAt: time }).decisions).toEqual(decisions);
  });

  it("records a re-check's stale items without changing decisions, and keeps them when omitted", () => {
    const input = request(item("reader"), item("writer"));
    const { decisions: decided } = apply(input, recorded(input), decide("reader"));
    const { decisions: stale } = apply(input, decided, { type: "recheck", staleItemIds: ["writer"] });
    expect(stale).toEqual({ ...decided, stale: ["writer"] });
    expect(apply(input, stale, { type: "recheck" }).decisions.stale).toEqual(["writer"]);
    expect(apply(input, stale, { type: "recheck", staleItemIds: [] }).decisions.stale).toEqual([]);
    const merged = apply(input, stale, { type: "recheck", freshness: { stale: ["reader"], current: [] } }).decisions;
    expect(merged.stale).toEqual(["reader", "writer"]);
    expect(apply(input, merged, { type: "recheck", freshness: { stale: [], current: ["writer"] } }).decisions.stale).toEqual(["reader"]);
  });

  it.each([
    decide("open"),
    { ...decide("reader"), type: "change" },
    { type: "clear", itemId: "reader" },
    { type: "accept-rest", decidedAt: later },
    { type: "submit", submittedAt: later },
    { type: "carry-over", request: { ...request(item("reader")), revision: 2 }, snapshot: nextSnapshot },
  ] as const)("rejects $type after submit", (operation) => {
    const input = request(item("reader"), item("open"));
    const { decisions } = apply(input, recorded(input, "reader"), { type: "submit", submittedAt: time });
    expect(reduceReviewDecisions(input, decisions, operation)).toEqual({ ok: false, reason: "review-submitted" });
  });

  it("submits with open items, records refreshed staleness and restores editing on reopen", () => {
    const input = request(item("reader"), item("open"));
    const initial = recorded(input, "reader");
    const { decisions: submitted } = apply(input, initial, {
      type: "submit",
      submittedAt: later,
      staleItemIds: ["reader"],
    });
    expect(submitted).toMatchObject({
      state: "submitted",
      submittedAt: later,
      open: ["open"],
      stale: ["reader"],
      decisions: [{ basis: "current" }],
      summary: "1 of 2 decided: 1 accept; 1 still open.",
    });
    expect(reviewDecisionsSchema.parse(submitted)).toEqual(submitted);
    const { decisions: reopened } = apply(input, submitted, { type: "reopen", staleItemIds: [] });
    expect(reopened).toEqual(initial);
    expect(apply(input, reopened, decide("open")).decisions.open).toEqual([]);
  });

  it("carries unchanged decisions and reports changed, missing and invalid-action decisions as cleared", () => {
    const kept = item("kept");
    const changed = item("changed");
    const badAction = item("bad-action");
    const input = request(kept, changed, item("removed"), badAction);
    const previous = recorded(input, "kept", "changed", "removed", "bad-action");
    const invalid = previous.decisions.find(({ itemId }) => itemId === "bad-action")!;
    invalid.actionId = "retired";
    const { id, ...fields } = kept;
    const next = request(
      { ...fields, id },
      { ...changed, summary: "The proposal changed." },
      badAction,
      item("new"),
    );
    next.revision = 3;
    const result = apply(input, previous, { type: "carry-over", request: next, snapshot: nextSnapshot });
    expect(result.clearedItemIds).toEqual(["changed", "removed", "bad-action"]);
    expect(result.decisions).toMatchObject({
      revision: 3,
      snapshot: nextSnapshot,
      decisions: [previous.decisions[0]],
      open: ["changed", "bad-action", "new"],
      summary: "1 of 4 decided: 1 accept; 3 still open.",
    });
    expect(result.decisions.decisions).toEqual([previous.decisions[0]]);
  });

  it.each([
    { reviewId: "other-review", revision: 2, hash: nextSnapshot, reason: "invalid-revision" },
    { reviewId: "test-review", revision: 1, hash: nextSnapshot, reason: "invalid-revision" },
    { reviewId: "test-review", revision: 2, hash: "invalid", reason: "invalid-snapshot" },
  ])("rejects carry-over to $reviewId revision $revision with $reason", ({ reviewId, revision, hash, reason }) => {
    const input = request(item("reader"));
    const state = recorded(input, "reader");
    expect(reduceReviewDecisions(input, state, {
      type: "carry-over",
      request: { ...input, reviewId, revision },
      snapshot: hash,
    })).toEqual({ ok: false, reason });
  });

  it("rejects an edit against the superseded request after carry-over", () => {
    const input = request(item("reader"));
    const { decisions } = apply(input, recorded(input), {
      type: "carry-over",
      request: { ...input, revision: 2 },
      snapshot: nextSnapshot,
    });
    expect(reduceReviewDecisions(input, decisions, decide("reader"))).toEqual({ ok: false, reason: "request-mismatch" });
  });

  it.each([
    { ids: [], expected: "0 of 3 decided; 3 still open." },
    { ids: ["second", "first"], expected: "2 of 3 decided: 2 accept; 1 still open." },
    { ids: ["third", "first", "second"], expected: "3 of 3 decided: 2 accept, 1 hold." },
  ])("formats the summary for $ids", ({ ids, expected }) => {
    const accepted = item("first");
    const split = accepted.actions[1]!;
    const input = request(
      accepted,
      item("second", { actions: [{ id: "accept", kind: "custom", label: "ACCEPT", outcome: "Proceed." }, split] }),
      item("third", { actions: [{ id: "accept", kind: "later", label: "Hold", outcome: "Wait." }, split] }),
    );
    expect(recorded(input, ...ids).summary).toBe(expected);
  });

  it("formats a review with no items", () => {
    expect(recorded(request()).summary).toBe("0 of 0 decided.");
  });
});

describe("confirmed plans and decision sets", () => {
  const input = request(item("first"), item("second"), item("third"), item("blocked", { recommended: "split" }));
  const confirmed = (state: ReviewDecisions) => state.decisions.map(({ itemId, actionId, decidedAt }) => ({ itemId, actionId, decidedAt }));

  it("accepts the rest when the confirmed items are the ones it would decide, in any order", () => {
    const state = recorded(input, "first");
    const result = apply(input, state, { type: "accept-rest", decidedAt: later, confirmedItemIds: ["third", "second"] });
    expect(result.decisions.decisions.map(({ itemId }) => itemId)).toEqual(["first", "second", "third"]);
  });

  it.each([
    { name: "an item was cleared after a smaller plan was confirmed", decided: ["first"], confirmedItemIds: ["third"] },
    { name: "an item was decided after the plan was confirmed", decided: ["first", "second"], confirmedItemIds: ["second", "third"] },
    { name: "the plan repeats an item", decided: ["first"], confirmedItemIds: ["second", "second", "third"] },
    { name: "nothing was confirmed but items remain", decided: ["first"], confirmedItemIds: [] },
  ])("refuses accept-the-rest and decides nothing when $name", ({ decided, confirmedItemIds }) => {
    const state = recorded(input, ...decided);
    const result = reduceReviewDecisions(input, state, { type: "accept-rest", decidedAt: later, confirmedItemIds });
    expect(result).toEqual({ ok: false, reason: "plan-changed" });
  });

  it("refuses accept-the-rest when an item went stale since the plan was confirmed", () => {
    const state = recorded(input);
    const result = reduceReviewDecisions(input, state, {
      type: "accept-rest", decidedAt: later, confirmedItemIds: ["first", "second", "third"], freshness: { stale: ["third"], current: [] },
    });
    expect(result).toEqual({ ok: false, reason: "plan-changed" });
  });

  it("submits the confirmed decisions", () => {
    const state = recorded(input, "first", "second");
    const result = apply(input, state, { type: "submit", submittedAt: later, confirmedDecisions: confirmed(state).reverse() });
    expect(result.decisions.state).toBe("submitted");
  });

  it.each([
    {
      name: "a decision was added",
      current: (state: ReviewDecisions) => apply(input, state, decide("third")).decisions,
      reason: "decisions-changed",
    },
    {
      name: "a decision was cleared",
      current: (state: ReviewDecisions) => apply(input, state, { type: "clear", itemId: "second" }).decisions,
      reason: "decisions-changed",
    },
    {
      name: "a decision took another action",
      current: (state: ReviewDecisions) => apply(input, state, { type: "change", itemId: "first", actionId: "split", comment: "Split it.", decidedAt: later }).decisions,
      reason: "decisions-changed",
    },
    {
      name: "a decision was made again at a later time",
      current: (state: ReviewDecisions) => apply(input, state, { type: "change", itemId: "first", actionId: "accept", decidedAt: later }).decisions,
      reason: "decisions-changed",
    },
    {
      name: "every decision was cleared",
      current: (state: ReviewDecisions) => ["first", "second"].reduce((next, itemId) => apply(input, next, { type: "clear", itemId }).decisions, state),
      reason: "no-decisions",
    },
  ])("refuses a submit and stays open when $name", ({ current, reason }) => {
    const seen = recorded(input, "first", "second");
    const result = reduceReviewDecisions(input, current(seen), { type: "submit", submittedAt: later, confirmedDecisions: confirmed(seen) });
    expect(result).toEqual({ ok: false, reason });
  });

  it("refuses to submit a confirmed set that names a decision twice", () => {
    const state = recorded(input, "first", "second");
    const [first] = confirmed(state);
    const result = reduceReviewDecisions(input, state, { type: "submit", submittedAt: later, confirmedDecisions: [first!, first!] });
    expect(result).toEqual({ ok: false, reason: "decisions-changed" });
  });

  it("refuses a check that found unseen stale items when the confirmed decisions changed, and keeps the review as it was", () => {
    const seen = recorded(input, "first", "second");
    const now = apply(input, seen, { type: "clear", itemId: "second" }).decisions;
    const result = reduceReviewDecisions(input, now, {
      type: "recheck", confirmedDecisions: confirmed(seen), freshness: { stale: ["first"], current: [] },
    });
    expect(result).toEqual({ ok: false, reason: "decisions-changed" });
    const kept = apply(input, seen, { type: "recheck", confirmedDecisions: confirmed(seen), freshness: { stale: ["first"], current: [] } });
    expect(kept.decisions.state).toBe("open");
    expect(kept.decisions.stale).toEqual(["first"]);
  });

  it("does not check a submit or accept-the-rest that carries no confirmation", () => {
    const state = recorded(input);
    expect(apply(input, state, { type: "accept-rest", decidedAt: later }).decisions.decisions).toHaveLength(3);
    expect(apply(input, state, { type: "submit", submittedAt: later }).decisions.state).toBe("submitted");
  });
});
