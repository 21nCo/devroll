import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startReviewDaemon } from "./index.js";

const createdAt = "2026-12-15T09:00:00.000Z";
const changedAt = "2026-12-16T11:25:00.000Z";
const reviewId = "sample-confirmed";
const actions = [
  { id: "now", label: "Now", kind: "accept" as const, outcome: "Act today." },
  { id: "wait", label: "Wait", kind: "later" as const, outcome: "Act later." },
];
// Each item has its own Linear issue, so one can go stale on its own.
const item = (id: string, issue: string) => ({
  id, title: `Sample item ${id}`, summary: `Pick when to act on ${id}.`, group: "example", actions,
  recommended: "now", recommendationReason: "Ready to act.", comment: { requiredFor: [] },
  basis: [{ kind: "linear" as const, issue, updatedAt: createdAt }],
});
const request: ReviewRequest = {
  schema: "diffpanel.review/1", reviewId, revision: 1, title: "Sample confirmed",
  ask: "Choose an action for each sample.", requestedBy: { agent: "test-agent" }, createdAt,
  groups: [{ id: "example", title: "Example" }],
  items: [item("one", "EXAMPLE-1"), item("two", "EXAMPLE-2"), item("three", "EXAMPLE-3")],
};

interface Decisions { state: string; decisions: { itemId: string; actionId: string; decidedAt: string }[]; open: string[]; stale: string[] }

describe("confirmed Accept the rest and Submit", () => {
  let home: string;
  let stop: () => Promise<void>;
  let call: (route: string, body?: unknown) => Promise<Response>;
  let moved: string[];
  const act = (action: string, body: Record<string, unknown> = {}) => call(`/${reviewId}/${action}`, { revision: 1, ...body });
  const current = async () => (await (await call(`/${reviewId}`)).json() as { decisions: Decisions; cursor: number });
  const confirmedOf = (decisions: Decisions) => decisions.decisions.map(({ itemId, actionId, decidedAt }) => ({ itemId, actionId, decidedAt }));

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-confirmed-"));
    vi.stubEnv("DIFFPANEL_LINEAR_API_KEY", "test-linear-key");
    moved = [];
    const loopbackFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (input !== "https://api.linear.app/graphql") return loopbackFetch(input, init);
      return Response.json({ data: { issues: { nodes: ["EXAMPLE-1", "EXAMPLE-2", "EXAMPLE-3"].map((identifier) => (
        { identifier, updatedAt: moved.includes(identifier) ? changedAt : createdAt }
      )) } } });
    });
    const daemon = await startReviewDaemon({ home, port: 0 });
    stop = () => daemon.close();
    call = (route, body) => loopbackFetch(`${daemon.url}/api/reviews${route}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${daemon.info.token}` },
      ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    });
    expect((await call("", request)).status).toBe(200);
  });

  afterEach(async () => {
    await stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it("accepts the rest when the confirmed items are the plan, and refuses a plan that changed", async () => {
    expect((await act("decide", { itemId: "one", actionId: "wait" })).status).toBe(200);
    // The owner confirmed the plan with "one" decided; another tab cleared it before this request.
    expect((await act("clear", { itemId: "one" })).status).toBe(200);
    const before = await current();
    const refused = await act("accept-rest", { confirmedItemIds: ["two", "three"] });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "plan_changed" } });
    // Nothing was decided and no event was written for the refused request.
    expect(await current()).toEqual(before);

    const accepted = await act("accept-rest", { confirmedItemIds: ["three", "two", "one"] });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ state: "open", open: [] });
  });

  it("refuses an accept-the-rest plan that an item going stale changed", async () => {
    expect((await act("recheck")).status).toBe(200);
    moved.push("EXAMPLE-3");
    expect((await act("recheck")).status).toBe(200);
    const refused = await act("accept-rest", { confirmedItemIds: ["one", "two", "three"] });
    expect(refused.status).toBe(409);
    expect((await current()).decisions.decisions).toEqual([]);
    expect((await act("accept-rest", { confirmedItemIds: ["one", "two"] })).status).toBe(200);
  });

  it("submits the confirmed decisions and refuses a set that changed", async () => {
    expect((await act("decide", { itemId: "one", actionId: "now" })).status).toBe(200);
    expect((await act("decide", { itemId: "two", actionId: "now" })).status).toBe(200);
    const confirmed = confirmedOf((await current()).decisions);

    expect((await act("clear", { itemId: "two" })).status).toBe(200);
    const before = await current();
    const refused = await act("submit", { confirmedDecisions: confirmed });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "decisions_changed" } });
    expect(await current()).toEqual(before);

    const reconfirmed = confirmedOf(before.decisions);
    const submitted = await act("submit", { confirmedDecisions: reconfirmed });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({ state: "submitted" });
  });

  it("refuses a submit whose decisions were all cleared", async () => {
    expect((await act("decide", { itemId: "one", actionId: "now" })).status).toBe(200);
    const confirmed = confirmedOf((await current()).decisions);
    expect((await act("clear", { itemId: "one" })).status).toBe(200);
    const before = await current();
    const refused = await act("submit", { confirmedDecisions: confirmed });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "no_decisions" } });
    expect(await current()).toEqual(before);
    // The same refusal when the owner confirmed nothing at all.
    const none = await act("submit", { confirmedDecisions: [] });
    expect(none.status).toBe(409);
    expect((await current()).decisions.state).toBe("open");
  });

  it("keeps the review open and reports newly stale items for the confirmed decisions", async () => {
    expect((await act("decide", { itemId: "one", actionId: "now" })).status).toBe(200);
    const confirmed = confirmedOf((await current()).decisions);
    moved.push("EXAMPLE-2");
    const guarded = await act("submit", { seenStale: [], confirmedDecisions: confirmed });
    expect(guarded.status).toBe(200);
    expect(await guarded.json()).toMatchObject({ state: "open", stale: ["two"], basisCheck: { newlyStale: ["two"] } });
    const submitted = await act("submit", { seenStale: ["two"], confirmedDecisions: confirmed });
    expect(await submitted.json()).toMatchObject({ state: "submitted", stale: ["two"] });
  });

  it("refuses a changed decision set even when the check found stale items, and stores nothing", async () => {
    expect((await act("decide", { itemId: "one", actionId: "now" })).status).toBe(200);
    expect((await act("decide", { itemId: "two", actionId: "wait" })).status).toBe(200);
    const confirmed = confirmedOf((await current()).decisions);
    expect((await act("clear", { itemId: "two" })).status).toBe(200);
    moved.push("EXAMPLE-3");
    const before = await current();
    const refused = await act("submit", { seenStale: [], confirmedDecisions: confirmed });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "decisions_changed" } });
    expect(await current()).toEqual(before);
    expect(before.decisions.stale).toEqual([]);
  });

  it("still submits and accepts the rest for callers that confirm nothing", async () => {
    expect((await act("accept-rest")).status).toBe(200);
    expect((await act("submit")).status).toBe(200);
    expect((await current()).decisions).toMatchObject({ state: "submitted", open: [] });
  });

  it.each([
    ["accept-rest", { confirmedItemIds: "one" }],
    ["accept-rest", { confirmedItemIds: [1] }],
    ["submit", { confirmedDecisions: "one" }],
    ["submit", { confirmedDecisions: ["one"] }],
    ["submit", { confirmedDecisions: [{ itemId: "one", actionId: "now" }] }],
    ["submit", { confirmedDecisions: [{ itemId: "one", actionId: "now", decidedAt: "yesterday" }] }],
    ["submit", { seenStale: [], confirmedDecisions: [{ itemId: "one", actionId: "now", decidedAt: "2026-13-40T00:00:00Z" }] }],
  ])("rejects a malformed confirmation for %s: %j", async (action, body) => {
    expect((await act("decide", { itemId: "one", actionId: "now" })).status).toBe(200);
    const refused = await act(action, body);
    expect(refused.status).toBe(400);
    expect((await current()).decisions.state).toBe("open");
  });
});
