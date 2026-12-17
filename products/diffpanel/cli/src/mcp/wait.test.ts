import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { createDiffpanelMcpServer } from "./server.js";
import { decodeCursor, encodeCursor } from "./wait.js";

const reviewId = "wait-plan";

function fixture(): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId,
    revision: 1,
    title: "Regional rollout",
    ask: "Choose the rollout order.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-06-01T08:00:00Z",
    groups: [{ id: "regions", title: "Regions" }],
    items: ["east", "west"].map((id) => ({
      id, group: "regions", title: id, summary: `Roll out in the ${id} region.`,
      actions: [
        { id: "now", kind: "accept", label: "Roll out", outcome: "Roll out today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Roll out next week." },
      ],
      recommended: "now",
      recommendationReason: "The previous region is healthy.",
      comment: { requiredFor: ["later"] },
      basis: [],
    })),
  };
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("wait_for_decisions", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;
  const unexpected: unknown[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-wait-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    const server = createDiffpanelMcpServer({ home, onError: (error) => unexpected.push(error) });
    client = new Client({ name: "diffpanel-wait-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
    expect(unexpected.splice(0)).toEqual([]);
  });

  async function call(name: string, args: Body = {}): Promise<CallToolResult> {
    return await client.callTool({ name, arguments: args }) as CallToolResult;
  }

  async function ok(name: string, args: Body = {}): Promise<Body> {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  }

  async function errorOf(name: string, args: Body = {}): Promise<Body> {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    return (result.structuredContent as Body).error;
  }

  /** The owner acting in the review page. */
  async function owner(action: string, body: Body): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision: 1, ...body }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
  }

  const kinds = (result: Body) => (result.events as Body[]).map((event) => event.kind);

  it("returns at once without a cursor, with the current decisions", async () => {
    await ok("publish_review", { request: fixture() });
    await owner("decide", { itemId: "east", actionId: "now" });
    const first = await ok("wait_for_decisions", { reviewId });
    expect(first).toMatchObject({ outcome: "events", events: [], decisions: { decisions: [{ itemId: "east", actionId: "now" }], open: ["west"] } });
    expect(decodeCursor(reviewId, first.cursor)).toBeGreaterThan(0);
  });

  it("is released by a decision made during the wait, and its cursor resumes from there", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    const waiting = ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    await sleep(300);
    await owner("decide", { itemId: "east", actionId: "now" });
    const woken = await waiting;
    expect(woken).toMatchObject({ outcome: "events", decisions: { decisions: [{ itemId: "east" }] } });
    expect(kinds(woken)).toEqual(["decided"]);
    // Nothing is repeated, and a later decision is the only event of the next wait.
    const next = ok("wait_for_decisions", { reviewId, cursor: woken.cursor, timeoutSeconds: 30 });
    await sleep(300);
    await owner("decide", { itemId: "west", actionId: "later", comment: "Next week." });
    const second = await next;
    expect(second.events).toMatchObject([{ kind: "decided", itemId: "west" }]);
  });

  it("returns events that arrive together in order, and the next call gets the rest", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    await owner("decide", { itemId: "east", actionId: "now" });
    await owner("decide", { itemId: "west", actionId: "now" });
    await owner("refresh", { itemId: null });
    const batch = await ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    expect(kinds(batch)).toEqual(["decided", "decided", "refresh_requested"]);
    expect(batch.events.map((event: Body) => event.sequence)).toEqual([...batch.events.map((event: Body) => event.sequence)].sort((a, b) => a - b));
    const after = await ok("wait_for_decisions", { reviewId, cursor: batch.cursor, timeoutSeconds: 1 });
    expect(after).toMatchObject({ outcome: "timeout", events: [] });
  });

  it("times out with the same cursor", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    const started = Date.now();
    const result = await ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 1 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(result).toMatchObject({ outcome: "timeout", events: [], cursor });
  });

  it("limits the timeout to 1 through 1800 seconds", async () => {
    for (const timeoutSeconds of [0, 1801, 1.5]) {
      expect((await call("wait_for_decisions", { reviewId, timeoutSeconds })).isError).toBe(true);
    }
  });

  it("wakes for submit and reopen", async () => {
    await ok("publish_review", { request: fixture() });
    await owner("decide", { itemId: "east", actionId: "now" });
    await owner("decide", { itemId: "west", actionId: "now" });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    await owner("submit", {});
    const submitted = await ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    expect(kinds(submitted)).toEqual(["submitted"]);
    await owner("reopen", {});
    expect(kinds(await ok("wait_for_decisions", { reviewId, cursor: submitted.cursor, timeoutSeconds: 30 }))).toEqual(["reopened"]);
  });

  it("is not released by the agent's own mark_applied or reply", async () => {
    await ok("publish_review", { request: fixture() });
    await owner("decide", { itemId: "east", actionId: "now" });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    await ok("get_decisions", { reviewId });
    const waiting = ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 2 });
    await sleep(300);
    await ok("mark_working", { reviewId, itemId: "east" });
    await ok("mark_applied", { reviewId, itemId: "east" });
    await ok("reply", { reviewId, itemId: "west", text: "Which region first?" });
    const result = await waiting;
    expect(result).toMatchObject({ outcome: "timeout", events: [], progress: [{ itemId: "east", status: "applied" }], replies: [{ itemId: "west" }] });
    expect(result.cursor).toBe(cursor);
  });

  it("lets the agent act on what a wait returned", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    const waiting = ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    await sleep(300);
    await owner("decide", { itemId: "east", actionId: "now" });
    await waiting;
    expect(await ok("mark_working", { reviewId, itemId: "east" })).toMatchObject({ status: "working" });
  });

  it("resumes from a saved cursor after a daemon restart without losing or repeating events", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    await owner("decide", { itemId: "east", actionId: "now" });
    const first = await ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    await daemon.close();
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    await owner("decide", { itemId: "west", actionId: "now" });
    const second = await ok("wait_for_decisions", { reviewId, cursor: first.cursor, timeoutSeconds: 30 });
    expect(second.events).toMatchObject([{ kind: "decided", itemId: "west" }]);
  });

  it("keeps waiting through a daemon restart", async () => {
    await ok("publish_review", { request: fixture() });
    const { cursor } = await ok("wait_for_decisions", { reviewId });
    const waiting = ok("wait_for_decisions", { reviewId, cursor, timeoutSeconds: 30 });
    await sleep(300);
    await daemon.close();
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    await owner("decide", { itemId: "east", actionId: "now" });
    expect((await waiting).events).toMatchObject([{ kind: "decided", itemId: "east" }]);
  });

  it("does not remember what a cancelled wait read", async () => {
    await ok("publish_review", { request: fixture() });
    await owner("decide", { itemId: "east", actionId: "now" });
    const read = await ok("get_decisions", { reviewId });
    const cancel = new AbortController();
    const cancelled = client.callTool({ name: "wait_for_decisions", arguments: { reviewId, cursor: encodeCursor(reviewId, read.cursor), timeoutSeconds: 30 } },
      undefined, { signal: cancel.signal });
    const settled = cancelled.then(() => "done", () => "cancelled");
    await sleep(300);
    cancel.abort();
    expect(await settled).toBe("cancelled");
    await owner("change", { itemId: "east", actionId: "later", comment: "Next week." });
    await sleep(500);
    expect(await errorOf("mark_applied", { reviewId, itemId: "east" })).toMatchObject({ code: "decision_changed" });
  });

  it("refuses a cursor that is unreadable or from another review", async () => {
    await ok("publish_review", { request: fixture() });
    for (const cursor of ["nope", "", "e30", encodeCursor("other", 3), Buffer.from("[1]").toString("base64url"), Buffer.from([0x7b, 0x22, 0x72, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]).toString("base64url"),
      Buffer.from(JSON.stringify({ r: reviewId, s: -1 })).toString("base64url")]) {
      expect(await errorOf("wait_for_decisions", { reviewId, cursor })).toMatchObject({ code: "invalid_cursor" });
    }
  });

  it("answers an unknown review", async () => {
    expect(await errorOf("wait_for_decisions", { reviewId: "missing" })).toMatchObject({ code: "review_not_found" });
    expect(await errorOf("wait_for_decisions", { reviewId: "missing", cursor: encodeCursor("missing", 0), timeoutSeconds: 1 }))
      .toMatchObject({ code: "review_not_found" });
  });
});
