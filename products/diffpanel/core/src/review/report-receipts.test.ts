import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createReviewDecisions, hashReviewSnapshot, isDecisionItem, reduceReviewDecisions, reviewDecisionsSchema,
  validateReviewRequest, type ReviewDecisionOperation, type ReviewDecisions, type ReviewRequest,
} from "../index.js";

const fixture = new URL("../../../examples/reports/monday-bundle.json", import.meta.url);
const parsed = validateReviewRequest(JSON.parse(readFileSync(fixture, "utf8")));
if (!parsed.valid) throw new Error(parsed.errors.join("\n"));
const request = parsed.request;
const at = "2026-01-05T09:00:00Z";
const later = "2026-01-05T09:30:00Z";
const snapshot = "0".repeat(64);
const empty = createReviewDecisions(request, snapshot);
const read = { type: "read-report", itemId: "weekly-pulse", at } as const;
const acknowledge = { type: "acknowledge-report", itemId: "weekly-pulse", at } as const;
const unacknowledge = { type: "unacknowledge-report", itemId: "weekly-pulse" } as const;
const ask = {
  type: "ask-decision", itemId: "weekly-pulse", line: "nightly-partial", comment: "Compare retry and alert options.", at,
} as const;
const withdraw = { type: "withdraw-decision-ask", itemId: ask.itemId, line: ask.line } as const;

function apply(state: ReviewDecisions, operation: ReviewDecisionOperation, input: ReviewRequest = request) {
  const result = reduceReviewDecisions(input, state, operation);
  if (!result.ok) throw new Error(`Unexpected ${operation.type} rejection: ${result.reason}`);
  return result.decisions;
}

describe("report receipts", () => {
  const reportsOnly = { ...request, items: request.items.filter((item) => item.type === "report") };
  const decisionsOnly = { ...request, items: request.items.filter(isDecisionItem) };
  const decisionIds = decisionsOnly.items.map(({ id }) => id);

  it.each([
    { name: "mixed", input: request, ids: decisionIds, hasReports: true },
    { name: "reports only", input: reportsOnly, ids: [], hasReports: true },
    { name: "decisions only", input: decisionsOnly, ids: decisionIds, hasReports: false },
  ])("counts decision items in a $name review", ({ input, ids, hasReports }) => {
    const start = createReviewDecisions(input, snapshot);
    expect(start.open).toEqual(ids);
    expect(start.summary).toMatch(new RegExp(`^0 of ${ids.length} decided`));
    expect("reports" in start).toBe(hasReports);
    const after = apply(start, { type: "accept-rest", decidedAt: at }, input);
    expect(after.decisions.map(({ itemId }) => itemId)).toEqual(ids);
    expect(after.open).toEqual([]);
    expect(after.summary).toMatch(new RegExp(`^${ids.length} of ${ids.length} decided`));
    expect(after.reports).toEqual(start.reports);
  });

  it("records only the first open and returns the prior state on repeated receipt writes", () => {
    const state = [read, acknowledge, ask].reduce((current, operation) => apply(current, operation), empty);
    const operations = [read, acknowledge, ask] as const;
    for (const operation of operations) {
      expect(reduceReviewDecisions(request, state, { ...operation, at: later })).toEqual({
        ok: true, decisions: state, clearedItemIds: [],
      });
    }
    expect(state.reports?.[0]).toEqual({
      itemId: "weekly-pulse", readAt: at, acknowledgedAt: at, decisionAsked: [{
        line: "nightly-partial", text: "The nightly build stopped early on two nights", comment: ask.comment, at,
      }],
    });
    expect(empty.reports?.[0]).toEqual({ itemId: "weekly-pulse", decisionAsked: [] });
  });

  it("allows first reads after Submit and freezes acknowledgment and ask changes until Reopen", () => {
    const submitted = apply(apply(apply(empty, acknowledge), ask), { type: "submit", submittedAt: at });
    const afterRead = apply(submitted, { ...read, at: later });
    expect(afterRead).toMatchObject({ state: "submitted", submittedAt: at, reports: [{ readAt: later }, {}, {}, {}, {}] });
    for (const operation of [acknowledge, unacknowledge, ask, withdraw]) {
      expect(reduceReviewDecisions(request, afterRead, operation)).toEqual({ ok: false, reason: "review-submitted" });
    }
    const reopened = apply(afterRead, { type: "reopen" });
    const cleared = apply(apply(reopened, unacknowledge), withdraw);
    expect(cleared.reports?.[0]).toEqual({ itemId: ask.itemId, readAt: later, decisionAsked: [] });
    expect(apply(apply(cleared, { ...acknowledge, at: later }), { ...ask, at: later }).reports?.[0])
      .toMatchObject({ acknowledgedAt: later, decisionAsked: [{ at: later }] });
  });

  it("keeps submitted decision freshness unchanged even if a caller attaches it to a report read", () => {
    const stale = createReviewDecisions(request, snapshot, ["retry-nightly"]);
    const submitted = apply(apply(stale, read), { type: "submit", submittedAt: at });
    const retry = { ...read, at: later, freshness: { current: ["retry-nightly"], stale: [] }, staleItemIds: [] };
    expect(submitted.stale).toEqual(["retry-nightly"]);
    expect(reduceReviewDecisions(request, submitted, retry)).toEqual({
      ok: true, decisions: submitted, clearedItemIds: [],
    });
  });

  it.each([
    { operation: { ...read, itemId: "missing" }, reason: "unknown-item" },
    { operation: { ...acknowledge, itemId: "retry-nightly" }, reason: "unknown-item" },
    { operation: { ...read, at: "yesterday" }, reason: "invalid-timestamp" },
    { operation: { ...ask, line: "missing" }, reason: "unknown-attention-line" },
    { operation: { ...ask, line: "flaky-upload" }, reason: "unknown-attention-line" },
    { operation: { ...withdraw, line: "summary" }, reason: "unknown-attention-line" },
  ])("rejects $operation.type with $reason", ({ operation, reason }) => {
    expect(reduceReviewDecisions(request, empty, operation)).toEqual({ ok: false, reason });
  });

  it("carries receipts for canonically unchanged reports and clears them when report content changes", () => {
    const flaky = { ...ask, itemId: "flaky-tests", line: "flaky-upload" };
    const previous = apply(apply(apply(apply(empty, read), acknowledge), ask), flaky);
    const next = {
      ...request, revision: request.revision + 1,
      items: request.items.map((item) => {
        if (item.id === flaky.itemId && item.type === "report") {
          return { ...item, report: { ...item.report, blocks: [...item.report.blocks, { type: "text" as const, text: "Updated." }] } };
        }
        const { title, ...rest } = item;
        return { ...rest, title };
      }),
    };
    const result = apply(previous, { type: "carry-over", request: next, snapshot: "1".repeat(64) });
    expect(result.reports?.find(({ itemId }) => itemId === read.itemId)).toEqual(previous.reports?.[0]);
    expect(result.reports?.find(({ itemId }) => itemId === flaky.itemId)).toEqual({ itemId: flaky.itemId, decisionAsked: [] });
    expect(result.open).toEqual(previous.open);
  });

  it("matches the checked-in Monday decisions document", async () => {
    const initial = createReviewDecisions(request, await hashReviewSnapshot(request));
    const operations: ReviewDecisionOperation[] = [
      read, { ...read, itemId: "flaky-tests", at: later }, acknowledge, ask,
      { type: "decide", itemId: "retry-nightly", actionId: "retry", decidedAt: at },
      { type: "accept-rest", decidedAt: later },
      { type: "submit", submittedAt: later },
    ];
    const result = operations.reduce((state, operation) => apply(state, operation), initial);
    const expected = readFileSync(new URL("monday-decisions.json", fixture), "utf8");
    expect(reviewDecisionsSchema.parse(result)).toEqual(JSON.parse(expected));
    expect(JSON.stringify(result, null, 2) + "\n").toBe(expected);
  });
});
