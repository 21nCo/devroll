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

  /** An agent tool call that must succeed. */
  const agent = async (name: string, args: Body = {}): Promise<Body> => {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Body;
  };

  /** The owner acting in the review page: decide, change, submit or reopen. */
  const owner = async (action: string, body: Body = {}): Promise<void> => {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision: 1, ...body }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
  };

  const progressOf = async () => (await agent("get_decisions", { reviewId })).progress as Body[];

  it("releases a held item in a submitted review when the owner changes the decision, and the summary then posts", async () => {
    await agent("publish_review", { request });
    await owner("decide", { itemId: "nightly", actionId: "move" });
    const first = await agent("wait_for_decisions", { reviewId });
    await agent("mark_working", { reviewId, itemId: "nightly", note: "Moving the job." });
    await agent("mark_applied", { reviewId, itemId: "nightly" });
    expect(await progressOf()).toMatchObject([{ itemId: "nightly", status: "applied" }]);

    // The owner changes the decision after the move and submits: the agent cannot undo the move, so the item is held.
    await owner("change", { itemId: "nightly", actionId: "later", comment: "Keep the old queue until next week." });
    await owner("submit");
    const held = await agent("wait_for_decisions", { reviewId, cursor: first.cursor, timeoutSeconds: 5 });
    expect(held.events.map((event: Body) => event.kind)).toEqual(expect.arrayContaining(["changed", "submitted"]));
    expect(held.decisions).toMatchObject({ state: "submitted", decisions: [{ itemId: "nightly", actionId: "later" }] });
    expect(held.progress).toEqual([]);

    // The agent's own reply is not an answer: it wakes nothing and releases nothing.
    await agent("reply", { reviewId, itemId: "nightly", text: "The job already moved; holding this item." });
    const quiet = await agent("wait_for_decisions", { reviewId, cursor: held.cursor, timeoutSeconds: 1 });
    expect(quiet).toMatchObject({ outcome: "timeout", events: [] });
    expect(await progressOf()).toEqual([]);

    // The owner reopens the review and changes the decision to match the result. The agent reads it, completes the
    // item without repeating the move, and the review, submitted again, has its summary.
    await owner("reopen");
    await owner("change", { itemId: "nightly", actionId: "move", comment: "Leave the job on the new queue." });
    const released = await agent("wait_for_decisions", { reviewId, cursor: quiet.cursor, timeoutSeconds: 5 });
    expect(released.events.map((event: Body) => event.kind)).toContain("changed");
    expect((await agent("get_decisions", { reviewId })).decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "move" }]);
    await agent("mark_applied", { reviewId, itemId: "nightly" });
    await owner("submit");
    const final = await agent("get_decisions", { reviewId });
    expect(final.decisions.state).toBe("submitted");
    expect(final.progress).toMatchObject([{ itemId: "nightly", status: "applied" }]);
    expect(`Review submitted: ${final.decisions.summary}`).toBe("Review submitted: 1 of 1 decided: 1 move.");
  });

  it("tells agents how a hold is released and what supplies a confirmed copy", () => {
    expect(skill).toMatch(/releases the hold by changing the decision again \(a `changed` event, or a `decided` event after a `cleared` one; a submitted review must be reopened first\) or by an answer where the ask lives/);
    expect(skill).toMatch(/Your own `reply` is never an answer, and the owner cannot post one/);
    expect(skill).toMatch(/When every held item is released and handled, read `get_decisions` again and, if the review is still `submitted`, every current decision is handled and no item is held, post the summary/);
    expect(skill).toMatch(/the publish result carries identifiers and the `snapshot`, never the request, so it supplies the snapshot to compare/);
    expect(skill).not.toMatch(/from your own publish or from the publisher's receipt/);
  });
});
