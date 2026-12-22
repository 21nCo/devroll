import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiffpanelMcpServer } from "../mcp/server.js";
import { startReviewDaemon } from "../serve/index.js";

const skill = readFileSync(new URL("../../../skills/diffpanel-review/SKILL.md", import.meta.url), "utf8");
const reviewId = "lost-publish-plan";

function intended(revision = 1, summary = "Move the job to the new queue."): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId,
    revision,
    title: "Queue migration",
    ask: "Choose how to migrate.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-06-01T08:00:00Z",
    groups: [{ id: "jobs", title: "Jobs" }],
    items: [{
      id: "nightly", group: "jobs", title: "Nightly job", summary,
      actions: [
        { id: "move", kind: "accept", label: "Move", outcome: "Move the job today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Move the job next week." },
      ],
      recommended: "move",
      recommendationReason: "The new queue is healthy.",
      comment: { requiredFor: [] },
      basis: [],
    }],
  };
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("recovering a publish whose response was lost", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;
  let loseNextPublish: "after-store" | "before-store" | null = null;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-lost-publish-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    // The agent's publish reaches the daemon, or not, and its answer never comes back: a reset connection.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const lose = loseNextPublish;
      if (lose && init?.method === "POST" && String(input).endsWith("/api/reviews")) {
        loseNextPublish = null;
        if (lose === "after-store") await realFetch(input, init);
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      }
      return realFetch(input, init);
    });
    const server = createDiffpanelMcpServer({ home, onError: (error) => { throw error; } });
    client = new Client({ name: "diffpanel-lost-publish-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });

  const call = async (name: string, args: Body = {}) => await client.callTool({ name, arguments: args }) as CallToolResult;

  async function ok(name: string, args: Body = {}): Promise<Body> {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  }

  async function errorCode(name: string, args: Body = {}): Promise<string> {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    return (result.structuredContent as Body).error.code;
  }

  async function publishLosingResponse(request: ReviewRequest, lose: "after-store" | "before-store" = "after-store"): Promise<void> {
    loseNextPublish = lose;
    expect(await errorCode("publish_review", { request })).toBe("daemon_unavailable");
  }

  /** What the owner reads in the review page's JSON drawer. */
  async function page(): Promise<Body> {
    const response = await realFetch(`${daemon.url}/api/reviews/${reviewId}`, { headers: { authorization: `Bearer ${daemon.info.token}` } });
    expect(response.status).toBe(200);
    return await response.json() as Body;
  }

  async function owner(action: string, body: Body, revision = 1): Promise<void> {
    const response = await realFetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision, ...body }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
  }

  it("finds the stored revision and its page, which get_decisions alone does not give", async () => {
    await publishLosingResponse(intended());
    const read = await ok("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ reviewId, revision: 1, state: "open" });
    expect(JSON.stringify(read)).not.toContain(daemon.url);
    expect(read).not.toHaveProperty("request");
    const row = (await ok("list_reviews")).reviews.find((review: Body) => review.reviewId === reviewId);
    expect(row).toMatchObject({ revision: 1, state: "open", url: `${daemon.url}/r/${reviewId}` });
  });

  it("confirms a match: the page request equals the intended one and its snapshot equals get_decisions", async () => {
    await publishLosingResponse(intended());
    const stored = await page();
    expect(stored.request).toEqual(intended());
    expect(stored.decisions.snapshot).toBe((await ok("get_decisions", { reviewId })).decisions.snapshot);
  });

  it("shows a mismatch when another request holds the revision, so confirmation fails and the review is held", async () => {
    await ok("publish_review", { request: intended(1, "Move the job to a third queue.") });
    const stored = await page();
    expect(stored.request).not.toEqual(intended());
    expect(stored.decisions.revision).toBe(1);
    expect(await errorCode("publish_review", { request: intended() })).toBe("revision_not_newer");
  });

  it("retries the same request unchanged when nothing was stored", async () => {
    expect(await errorCode("get_decisions", { reviewId })).toBe("review_not_found");
    await ok("publish_review", { request: intended() });
    await publishLosingResponse(intended(2), "before-store");
    expect((await ok("get_decisions", { reviewId })).decisions.revision).toBe(1);
    expect(await ok("publish_review", { request: intended(2) })).toMatchObject({ revision: 2, url: `${daemon.url}/r/${reviewId}` });
  });

  it("answers an unchanged retry with revision_not_newer once the first publish has landed", async () => {
    await publishLosingResponse(intended());
    expect(await errorCode("publish_review", { request: intended() })).toBe("revision_not_newer");
  });

  /** The agent's step 5: the owner's pair and a fresh get_decisions must equal the pair noted in step 1. */
  async function confirmed(noted: Body, ownerPair?: Body): Promise<boolean> {
    const shown = ownerPair ?? (await page()).decisions;
    const fresh = (await ok("get_decisions", { reviewId })).decisions;
    return [shown, fresh].every((read) => read.revision === noted.revision && read.snapshot === noted.snapshot);
  }

  it("delivers a refresh requested before confirmation from the kept cursor, once the pair is confirmed", async () => {
    await publishLosingResponse(intended());
    const noted = (await ok("get_decisions", { reviewId })).decisions;
    const kept = await ok("wait_for_decisions", { reviewId });
    await owner("refresh", { itemId: null });
    expect((await page()).request).toEqual(intended());
    expect(await confirmed(noted)).toBe(true);
    const afterConfirmation = await ok("wait_for_decisions", { reviewId, cursor: kept.cursor, timeoutSeconds: 5 });
    expect(afterConfirmation.outcome).toBe("events");
    expect(afterConfirmation.events).toMatchObject([{ kind: "refresh_requested", itemId: null }]);
  });

  it("holds a queued refresh when a newer revision lands before confirmation", async () => {
    await publishLosingResponse(intended());
    const noted = (await ok("get_decisions", { reviewId })).decisions;
    const kept = await ok("wait_for_decisions", { reviewId });
    await owner("refresh", { itemId: null });
    // The owner reads a matching revision 1 pair, and revision 2 lands before the agent's fresh read.
    const ownerPair = (await page()).decisions;
    expect(ownerPair).toMatchObject({ revision: noted.revision, snapshot: noted.snapshot });
    await ok("publish_review", { request: intended(2, "Move the job after the freeze.") });
    // Only the fresh get_decisions differs from the noted pair, and that alone holds the replay.
    expect(await confirmed(noted, ownerPair)).toBe(false);
    // The noted pair can no longer match, so the agent reconciles instead of replaying from the kept cursor.
    // This read is the test's own probe, not an agent step: the held refresh is still queued behind that cursor.
    expect((await ok("get_decisions", { reviewId })).decisions.revision).toBe(2);
    expect((await ok("wait_for_decisions", { reviewId, cursor: kept.cursor, timeoutSeconds: 5 })).events)
      .toMatchObject([{ kind: "refresh_requested" }]);
  });

  it("returns a decision made before the cursor only in the fresh read, never as a later event", async () => {
    await publishLosingResponse(intended());
    await owner("decide", { itemId: "nightly", actionId: "move" });
    const kept = await ok("wait_for_decisions", { reviewId });
    expect(kept.decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "move" }]);
    const later = await ok("wait_for_decisions", { reviewId, cursor: kept.cursor, timeoutSeconds: 1 });
    expect(later.outcome).toBe("timeout");
    expect(later.events).toEqual([]);
    expect((await ok("get_decisions", { reviewId })).decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "move" }]);
  });

  it("tells agents the recovery steps the transcripts above follow", () => {
    expect(skill).toMatch(/## Recover a lost publish response/);
    expect(skill).toMatch(/`get_decisions` returns neither the URL nor the request/);
    expect(skill).toMatch(/`list_reviews` and take the row whose `reviewId` and `revision` match/);
    expect(skill).toMatch(/If that fails with `revision_not_newer`, the first publish landed meanwhile/);
    expect(skill).toMatch(/Share the link as unconfirmed, only through a channel the owner authorized/);
    expect(skill).toMatch(/JSON drawer's Request tab/);
    expect(skill).toMatch(/gives the revision and snapshot they read, and a fresh `get_decisions` returns that same pair, all equal to the pair you noted in step 1/);
    expect(skill).toMatch(/hold every decision and refresh/);
    expect(skill).toMatch(/for a later revision keep the cursor you already hold/);
    expect(skill).toMatch(/post the link where the ask lives as in section 2, items 2-3, /);
    expect(skill).toMatch(/including a `submitted` review, since the owner may have acted before your cursor/);
    expect(skill).toMatch(/delivers `refresh_requested` events that arrived on hold/);
    expect(skill).toMatch(/use a neutral status line unless the request details are authorized for that place/);
    expect(skill).toMatch(/Only when step 3 of this list captured an initial cursor \(a first publish\), ask the owner to restate in the private channel any item they asked to refresh before then/);
    expect(skill).toMatch(/A cursor you already held for a later revision replays every request after it, so do not ask for those again, and still handle any refresh request from an earlier return that is still pending/);
    expect(skill).toMatch(/do the same if step 3 captured one for a later revision because you held none/);
    expect(skill).toMatch(/keep the cursor you already hold, or do as for a first publish if you hold none/);
    expect(skill).toMatch(/returns as section 3 describes, including a `submitted` review/);
    expect(skill).toMatch(/If any pair differs, or the owner says the request does not match or does not confirm, hold every decision and refresh/);
  });
});
