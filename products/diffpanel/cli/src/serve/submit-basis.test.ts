import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewRequest } from "diffpanel";
import { afterEach, expect, it, vi } from "vitest";
import { startReviewDaemon } from "./index.js";

const createdAt = "2026-12-15T09:00:00.000Z";
const changedAt = "2026-12-16T11:25:00.000Z";
const request: ReviewRequest = {
  schema: "diffpanel.review/1", reviewId: "sample-basis", revision: 1, title: "Sample basis",
  ask: "Choose an action for the sample.", requestedBy: { agent: "test-agent" }, createdAt,
  groups: [{ id: "example", title: "Example" }],
  items: [{
    id: "sample", title: "Sample item", summary: "Pick when to act.", group: "example",
    actions: [
      { id: "now", label: "Now", kind: "accept", outcome: "Act today." },
      { id: "wait", label: "Wait", kind: "later", outcome: "Act later." },
    ],
    recommended: "now", recommendationReason: "Ready to act.", comment: { requiredFor: [] },
    basis: [{ kind: "linear", issue: "EXAMPLE-1", updatedAt: createdAt }],
  }],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("keeps a guarded submit open for an unseen stale item and returns the Linear timestamp", async () => {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-submit-basis-"));
  vi.stubEnv("DIFFPANEL_LINEAR_API_KEY", "test-linear-key");
  let updatedAt = createdAt;
  const localFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input !== "https://api.linear.app/graphql") throw new Error("Unexpected basis endpoint");
    return Response.json({ data: { issues: { nodes: [{ identifier: "EXAMPLE-1", updatedAt }] } } });
  });
  try {
    const daemon = await startReviewDaemon({ home, port: 0 });
    try {
      const post = (route: string, body: unknown) => localFetch(`${daemon.url}/api/reviews${route}`, {
        method: "POST", signal: AbortSignal.timeout(5_000), body: JSON.stringify(body),
        headers: { "content-type": "application/json", authorization: `Bearer ${daemon.info.token}` },
      });
      const itemPath = `/${request.reviewId}`;
      expect((await post("", request)).status).toBe(200);
      expect((await post(`${itemPath}/decide`, { revision: 1, itemId: "sample", actionId: "now" })).status).toBe(200);
      const before = await post(`${itemPath}/recheck`, { revision: 1 });
      expect(await before.json()).toMatchObject({ decisions: { stale: [] } });

      updatedAt = changedAt;
      const guarded = await post(`${itemPath}/submit`, { revision: 1, seenStale: [] });
      expect(await guarded.json()).toMatchObject({
        state: "open", stale: ["sample"], decisions: [{ itemId: "sample", basis: "current" }],
        basisCheck: { newlyStale: ["sample"], items: [{ checks: [{ issue: "EXAMPLE-1", updatedAt: changedAt }] }] },
      });
      const confirmed = await post(`${itemPath}/submit`, { revision: 1, seenStale: ["sample"] });
      expect(await confirmed.json()).toMatchObject({ state: "submitted", stale: ["sample"] });
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("returns the unchanged event cursor for a guarded submit that saves only freshness", async () => {
  const home = await mkdtemp(join(tmpdir(), "diffpanel-submit-cursor-"));
  vi.stubEnv("DIFFPANEL_LINEAR_API_KEY", "test-linear-key");
  const loopbackFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input !== "https://api.linear.app/graphql") throw new Error("Unexpected basis endpoint");
    return Response.json({ data: { issues: { nodes: [{ identifier: "EXAMPLE-1", updatedAt: changedAt }] } } });
  });
  try {
    const daemon = await startReviewDaemon({ home, port: 0 });
    try {
      const path = `/${request.reviewId}`;
      const call = (route: string, body?: unknown) => loopbackFetch(`${daemon.url}/api/reviews${route}`, {
        signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${daemon.info.token}` },
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
      expect((await call("", request)).status).toBe(200);
      const decided = await call(`${path}/decide`, { revision: 1, itemId: "sample", actionId: "now" });
      expect(decided.status).toBe(200);
      const { cursor } = await decided.json() as { cursor: number };
      expect(cursor).toBeGreaterThan(0);

      const guarded = await call(`${path}/submit`, { revision: 1, seenStale: [] });
      expect(guarded.status).toBe(200);
      const answer = await guarded.json();
      expect(answer).toMatchObject({
        cursor, state: "open", stale: ["sample"],
        basisCheck: { newlyStale: ["sample"], items: [{ checks: [{ issue: "EXAMPLE-1", updatedAt: changedAt }] }] },
      });
      const snapshot = await (await call(path)).json();
      expect(snapshot).toMatchObject({ cursor, decisions: { state: "open", stale: ["sample"] } });
      const { basisCheck, ...decisions } = answer;
      expect(decisions).toEqual({ ...snapshot.decisions, cursor });

      const rechecked = await call(`${path}/recheck`, { revision: 1 });
      expect(rechecked.status).toBe(200);
      expect(await rechecked.json()).toEqual({ decisions: snapshot.decisions, basisCheck: { items: basisCheck.items } });
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
