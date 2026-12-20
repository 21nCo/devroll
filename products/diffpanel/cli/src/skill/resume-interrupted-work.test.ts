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
const reviewId = "resume-plan";

function request(revision = 1): ReviewRequest {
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
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("resuming a review after an interruption", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  const clients: Client[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-resume-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });

  /** One agent session: its own MCP server, so it remembers nothing the earlier session read. */
  async function session(): Promise<(name: string, args?: Body) => Promise<Body>> {
    const server = createDiffpanelMcpServer({ home, onError: (error) => { throw error; } });
    const client = new Client({ name: "diffpanel-resume-test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverSide), client.connect(clientSide)]);
    clients.push(client);
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args }) as CallToolResult;
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      return result.structuredContent as Body;
    };
  }

  async function owner(action: string, body: Body, revision = 1): Promise<void> {
    const response = await fetch(`${daemon.url}/api/reviews/${reviewId}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision, ...body }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
  }

  it("shows an item left working by an exited agent, which the next session verifies before retrying", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await owner("decide", { itemId: "nightly", actionId: "move" });
    const processed = (await first("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 })).cursor;
    await first("get_decisions", { reviewId });
    await first("mark_working", { reviewId, itemId: "nightly", note: "Moving the job." });

    // The agent exits here, before mark_applied. The new session finds only the decision and a working marker.
    const second = await session();
    const read = await second("get_decisions", { reviewId });
    expect(read.decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "move" }]);
    expect(read.progress).toMatchObject([{ itemId: "nightly", status: "working", note: "Moving the job." }]);
    // The replay from the saved cursor has nothing pending: a timeout ends the replay, and the item is still verified and finished.
    expect((await second("wait_for_decisions", { reviewId, cursor: processed, timeoutSeconds: 1 })).outcome).toBe("timeout");

    // The agent checked the queue, saw the job already moved, and records it without moving it again.
    await second("mark_applied", { reviewId, itemId: "nightly" });
    expect((await second("get_decisions", { reviewId })).progress).toMatchObject([{ itemId: "nightly", status: "applied" }]);
  });

  it("shows a decision carried to a later revision without its working marker", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    await owner("decide", { itemId: "nightly", actionId: "move" });
    await first("get_decisions", { reviewId });
    await first("mark_working", { reviewId, itemId: "nightly" });
    await first("publish_review", { request: request(2) });

    const second = await session();
    const read = await second("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ revision: 2, decisions: [{ itemId: "nightly", actionId: "move" }] });
    // Progress is scoped to the revision, so nothing here says the action may already have run.
    expect(read.progress).toEqual([]);

    await second("mark_applied", { reviewId, itemId: "nightly" });
    expect((await second("get_decisions", { reviewId })).progress).toMatchObject([{ itemId: "nightly", status: "applied" }]);
  });

  it("replays a change made while the agent was offline from the saved cursor, before acting on it", async () => {
    // What the agent did outside Diffpanel: the side effect of A that B's start must follow a reconciliation of.
    const ledger: string[] = [];
    const first = await session();
    await first("publish_review", { request: request() });
    await owner("decide", { itemId: "nightly", actionId: "move" });
    await first("get_decisions", { reviewId });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await first("mark_working", { reviewId, itemId: "nightly" });
    ledger.push("moved the job today");
    await first("mark_applied", { reviewId, itemId: "nightly" });
    await owner("change", { itemId: "nightly", actionId: "later" });

    const second = await session();
    // The fresh read shows only B: the applied progress for A was deleted, so it cannot reveal that A ran.
    const read = await second("get_decisions", { reviewId });
    expect(read.decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "later" }]);
    expect(read.progress).toEqual([]);

    // The saved cursor keeps the change event, which sends the agent to reconcile A first.
    const replay = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    expect(replay.outcome).toBe("events");
    expect(replay.events).toMatchObject([{ kind: "changed", itemId: "nightly", decision: { actionId: "later" } }]);

    // The agent reconciles A's side effect first, then starts B.
    expect(ledger).toEqual(["moved the job today"]);
    await second("mark_working", { reviewId, itemId: "nightly", note: "Reconciling the first move, then delaying." });
    ledger.push("moved the job back");
    ledger.push("moved the job next week");
    await second("mark_applied", { reviewId, itemId: "nightly" });
    expect((await second("get_decisions", { reviewId })).progress).toMatchObject([{ itemId: "nightly", status: "applied" }]);
    expect(ledger).toEqual(["moved the job today", "moved the job back", "moved the job next week"]);
  });

  it("keeps the saved cursor through a fresh read, so the read does not consume the events", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await owner("decide", { itemId: "nightly", actionId: "move" });

    const second = await session();
    const read = await second("get_decisions", { reviewId });
    expect(read.decisions.decisions).toMatchObject([{ itemId: "nightly", actionId: "move" }]);
    const replay = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    expect(replay.events).toMatchObject([{ kind: "decided", itemId: "nightly" }]);
    expect(replay.cursor).not.toBe(saved);
  });

  it("tells agents the resume steps the transcripts above follow", () => {
    expect(skill).toMatch(/When you resume in a new session, read the current state with `get_decisions` and act on nothing yet/);
    expect(skill).toMatch(/with the last cursor you processed and a short `timeoutSeconds`/);
    expect(skill).toMatch(/every `changed` and `cleared` event from while you were away replays before you act on any decision you read fresh/);
    expect(skill).toMatch(/Without a saved cursor, compare what you last acted on with the fresh decisions/);
    expect(skill).toMatch(/In a new session, treat every decided item whose progress is not `applied` as possibly acted on already/);
    expect(skill).toMatch(/If the progress is `working` and you did not set it in this session, an earlier session stopped before `mark_applied`/);
    expect(skill).toMatch(/Progress is also empty after a new revision or after the owner changed the decision/);
    expect(skill).toMatch(/call `mark_applied` without repeating it/);
    expect(skill).toMatch(/call `mark_working`, do only what remains, call `mark_applied`, and go on to the next item/);
    expect(skill).toMatch(/already succeeded, call `mark_applied` without repeating it, and go on to the next item/);
    expect(skill).toMatch(/effects of an earlier action are present, handle the item as a `changed` one: reconcile them before anything else/);
    expect(skill).toMatch(/If you can verify that no action has run, continue with step 3\. A check that finds no trace but cannot rule one out counts as unverified/);
    expect(skill).toMatch(/3\. Otherwise call `mark_working`/);
    expect(skill).toMatch(/until a call times out/);
    expect(skill).toMatch(/held for a correction you could not reconcile or for earlier work you could not verify/);
    // Replay and reconciliation come before the ordinary per-item steps, so B is never started before A is reconciled.
    const at = (text: string) => {
      const index = skill.indexOf(text);
      expect(index, text).toBeGreaterThanOrEqual(0);
      return index;
    };
    expect(at("When you resume in a new session")).toBeGreaterThan(0);
    expect(at("When you resume in a new session")).toBeLessThan(at("First handle items with `changed` or `cleared` events"));
    expect(at("First handle items with `changed` or `cleared` events")).toBeLessThan(at("For each remaining decided item"));
    expect(at("check where the effects of the item's actions live")).toBeLessThan(at("do what that action's `outcome` says"));
    expect(skill).toMatch(/Never redo an item whose progress is `applied`/);
  });
});
