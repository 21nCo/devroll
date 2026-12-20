import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiffpanelMcpServer } from "../mcp/server.js";
import { startReviewDaemon } from "../serve/index.js";

const skill = readFileSync(new URL("../../../skills/diffpanel-review/SKILL.md", import.meta.url), "utf8");
const reviewId = "held-correction-plan";

const request: ReviewRequest = {
  schema: "diffpanel.review/1",
  reviewId,
  revision: 1,
  title: "Queue migration",
  ask: "Choose how to migrate.",
  requestedBy: { agent: "Test operator" },
  createdAt: "2026-06-01T08:00:00Z",
  groups: [{ id: "jobs", title: "Jobs" }],
  items: [{
    id: "nightly", group: "jobs", title: "Nightly job", summary: "Move the job to the new queue.",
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

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("releasing an item held for an unreconciled correction", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let client: Client;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-held-correction-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    const server = createDiffpanelMcpServer({ home, onError: (error) => { throw error; } });
    client = new Client({ name: "diffpanel-held-correction-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    await client.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });

  async function ok(name: string, args: Body = {}): Promise<Body> {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  }

  async function owner(action: string, body: Body): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision: 1, ...body }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
  }

  it("lets a thread reply release a held item in a submitted review, and the summary then posts", async () => {
    await ok("publish_review", { request });
    await owner("decide", { itemId: "nightly", actionId: "move" });
    const first = await ok("wait_for_decisions", { reviewId });
    // The agent acts on the first decision, then the owner changes it and submits before the agent reconciles.
    await ok("mark_working", { reviewId, itemId: "nightly", note: "Moving the job." });
    await ok("mark_applied", { reviewId, itemId: "nightly" });
    await owner("change", { itemId: "nightly", actionId: "later", comment: "Keep the old queue until next week." });
    await owner("submit", {});
    const held = await ok("wait_for_decisions", { reviewId, cursor: first.cursor, timeoutSeconds: 5 });
    expect(held.events.map((event: Body) => event.kind)).toEqual(expect.arrayContaining(["changed", "submitted"]));
    expect(held.decisions.state).toBe("submitted");
    // The move cannot be undone here, so the item stays held: no summary, no resolved ask.
    expect(held.replies).toEqual([]);

    // The owner's answer in the item's thread does not end the wait; only a fresh read shows it.
    await owner("replies", { itemId: "nightly", text: "Leave the job where it is, and report the new queue." });
    const quiet = await ok("wait_for_decisions", { reviewId, cursor: held.cursor, timeoutSeconds: 1 });
    expect(quiet.outcome).toBe("timeout");
    expect(quiet.events).toEqual([]);
    const released = await ok("get_decisions", { reviewId });
    expect(released.replies).toMatchObject([{ itemId: "nightly", text: "Leave the job where it is, and report the new queue." }]);

    // On release the agent finishes the item, and the review is still submitted, so the summary posts.
    await ok("mark_working", { reviewId, itemId: "nightly", note: "Reconciled with the owner's reply." });
    await ok("mark_applied", { reviewId, itemId: "nightly" });
    const final = await ok("get_decisions", { reviewId });
    expect(final.decisions.state).toBe("submitted");
    expect(`Review submitted: ${final.decisions.summary}`).toBe("Review submitted: 1 of 1 decided: 1 delay.");
  });

  it("tells agents how a hold is released and what supplies a confirmed copy", () => {
    expect(skill).toMatch(/releases the hold by changing the decision, by a `reply` in the item's thread, or by an answer where the ask lives/);
    expect(skill).toMatch(/A thread `reply` does not end `wait_for_decisions`, so while an item is held call `get_decisions` after each `timeout` and read its `replies`/);
    expect(skill).toMatch(/Once the item is handled and the review is still `submitted`, post the summary/);
    expect(skill).toMatch(/the publisher's receipt holds only `reviewId`, `revision` and `snapshot`, so it supplies the snapshot to compare, never the request/);
    expect(skill).not.toMatch(/from your own publish or from the publisher's receipt/);
  });
});
