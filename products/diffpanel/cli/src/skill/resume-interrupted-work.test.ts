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

const action = (id: string, kind: "accept" | "later", label: string, outcome: string) => ({ id, kind, label, outcome });

function request(revision = 1): ReviewRequest {
  const item = {
    id: "nightly",
    group: "jobs",
    title: "Nightly export",
    summary: "Run the export on the new queue.",
    actions: [
      action("move", "accept", "Run now", "Run the export today."),
      action("later", "later", "Postpone", "Run the export next week."),
    ],
    recommended: "move",
    recommendationReason: "The new queue has no backlog.",
    comment: { requiredFor: [] },
    basis: [],
  };
  return {
    schema: "diffpanel.review/1",
    reviewId,
    revision,
    title: "Export schedule",
    ask: "Choose when the export runs.",
    requestedBy: { agent: "Resume test" },
    createdAt: "2026-06-02T09:30:00Z",
    groups: [{ id: "jobs", title: "Exports" }],
    items: [item],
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

  type Session = Awaited<ReturnType<typeof session>>;

  /** The owner decides the item, and the agent reads that decision and starts working on it. */
  async function decideAndStart(agent: Session): Promise<void> {
    await owner("decide", { itemId: "nightly", actionId: "move" });
    await agent("get_decisions", { reviewId });
    await agent("mark_working", { reviewId, itemId: "nightly" });
  }

  /** Marks the item applied and checks the progress a later read shows for it. */
  async function applyAndCheck(agent: Session): Promise<void> {
    await agent("mark_applied", { reviewId, itemId: "nightly" });
    expect((await agent("get_decisions", { reviewId })).progress).toMatchObject([{ itemId: "nightly", status: "applied" }]);
  }

  function expectDecision(read: Body, actionId: string): void {
    expect(read.decisions.decisions).toMatchObject([{ itemId: "nightly", actionId }]);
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
    expectDecision(read, "move");
    expect(read.progress).toMatchObject([{ itemId: "nightly", status: "working", note: "Moving the job." }]);
    // The replay from the saved cursor has nothing pending: a timeout ends the replay, and the item is still verified and finished.
    expect((await second("wait_for_decisions", { reviewId, cursor: processed, timeoutSeconds: 1 })).outcome).toBe("timeout");

    // The agent checked the queue, saw the job already moved, and records it without moving it again.
    await applyAndCheck(second);
  });

  it("shows a decision carried to a later revision without its working marker", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    await decideAndStart(first);
    await first("publish_review", { request: request(2) });

    const second = await session();
    const read = await second("get_decisions", { reviewId });
    expect(read.decisions).toMatchObject({ revision: 2, decisions: [{ itemId: "nightly", actionId: "move" }] });
    // Progress is scoped to the revision, so nothing here says the action may already have run.
    expect(read.progress).toEqual([]);

    await applyAndCheck(second);
  });

  it("replays a change made while the agent was offline from the saved cursor, before acting on it", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    await owner("decide", { itemId: "nightly", actionId: "move" });
    await first("get_decisions", { reviewId });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await first("mark_working", { reviewId, itemId: "nightly" });
    await first("mark_applied", { reviewId, itemId: "nightly" });
    await owner("change", { itemId: "nightly", actionId: "later" });

    const second = await session();
    // The fresh read shows only B: the applied progress for A was deleted, so it cannot reveal that A ran.
    const read = await second("get_decisions", { reviewId });
    expectDecision(read, "later");
    expect(read.progress).toEqual([]);

    // The saved cursor keeps the change event, which sends the agent to reconcile A first.
    const replay = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    expect(replay.outcome).toBe("events");
    expect(replay.events).toMatchObject([{ kind: "changed", itemId: "nightly", decision: { actionId: "later" } }]);

    await second("mark_working", { reviewId, itemId: "nightly", note: "Reconciling the first move, then delaying." });
    await applyAndCheck(second);
  });

  it("keeps the saved cursor through a fresh read, so the read does not consume the events", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await owner("decide", { itemId: "nightly", actionId: "move" });

    const second = await session();
    expectDecision(await second("get_decisions", { reviewId }), "move");
    const replay = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    expect(replay.events).toMatchObject([{ kind: "decided", itemId: "nightly" }]);
    expect(replay.cursor).not.toBe(saved);
  });

  interface Call { name: string; result: Body }

  /** Records what an agent called and what it got back, in order. */
  function recorded(agent: Session): { agent: Session; calls: Call[] } {
    const calls: Call[] = [];
    return { calls, agent: async (name, args) => {
      const result = await agent(name, args);
      calls.push({ name, result });
      return result;
    } };
  }

  const position = ({ decisions: { revision, state, decisions } }: Body) => JSON.stringify({ revision, state, decisions });

  /**
   * The skill's rule: a replay is complete once a wait times out with the same decisions as the read before it.
   * A fresh read after that keeps it complete only while it shows the same decisions.
   */
  function workBeforeReplay(calls: Call[]): string[] {
    const early: string[] = [];
    let complete = false;
    let previous: string | undefined;
    for (const { name, result } of calls) {
      if (name === "mark_working" || name === "mark_applied") {
        if (!complete) early.push(name);
      } else {
        const current = position(result);
        complete = current === previous && (name === "get_decisions" ? complete : result.outcome === "timeout");
        previous = current;
      }
    }
    return early;
  }

  /** A ran and was applied, then the owner chose B offline, and chose A again after the first replay batch. */
  async function changedTwice(startAfterFirstBatch: boolean): Promise<{ calls: Call[]; batches: Body[] }> {
    const first = await session();
    await first("publish_review", { request: request() });
    await decideAndStart(first);
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;
    await first("mark_applied", { reviewId, itemId: "nightly" });
    await owner("change", { itemId: "nightly", actionId: "later" });

    const { agent, calls } = recorded(await session());
    expectDecision(await agent("get_decisions", { reviewId }), "later");
    const batches = [await agent("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 })];
    if (startAfterFirstBatch) await agent("mark_working", { reviewId, itemId: "nightly", note: "Postponing the export." });
    await owner("change", { itemId: "nightly", actionId: "move" });
    while (batches.at(-1)!.outcome === "events") {
      batches.push(await agent("wait_for_decisions", { reviewId, cursor: batches.at(-1)!.cursor, timeoutSeconds: 1 }));
    }
    // The replay is complete, so the agent reads the latest decision. A already ran, so it records A without running it again.
    expectDecision(await agent("get_decisions", { reviewId }), "move");
    await applyAndCheck(agent);
    return { calls, batches };
  }

  it("replays a second batch before any work, so a superseded action never starts", async () => {
    const { calls, batches } = await changedTwice(false);
    expect(batches.map(({ outcome }) => outcome)).toEqual(["events", "events", "timeout"]);
    expect(batches.slice(0, 2).map(({ events }) => events)).toMatchObject([
      [{ kind: "changed", itemId: "nightly", decision: { actionId: "later" } }],
      [{ kind: "changed", itemId: "nightly", decision: { actionId: "move" } }],
    ]);
    expect(workBeforeReplay(calls)).toEqual([]);
    expect(calls.map(({ name }) => name)).not.toContain("mark_working");
  });

  it("rejects a transcript that starts the corrective move before the second batch", async () => {
    const { calls } = await changedTwice(true);
    expect(workBeforeReplay(calls)).toEqual(["mark_working"]);
  });

  it("does not take a timeout as a complete replay when its snapshot is newer than its events", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    await decideAndStart(first);
    await first("mark_applied", { reviewId, itemId: "nightly" });
    const saved = (await first("wait_for_decisions", { reviewId })).cursor;

    const { agent: second, calls } = recorded(await session());
    const before = await second("get_decisions", { reviewId });
    expectDecision(before, "move");

    // The owner clears the applied item and submits after the wait stops listening and before it reads its snapshot.
    const realFetch = globalThis.fetch;
    let listening = false;
    globalThis.fetch = async (input, init) => {
      if (String(input).includes("/events?")) listening = true;
      else if (listening) {
        listening = false;
        await owner("clear", { itemId: "nightly" });
        await owner("submit", {});
      }
      return realFetch(input, init);
    };
    let raced: Body;
    try {
      raced = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(raced).toMatchObject({ outcome: "timeout", events: [], cursor: saved, decisions: { state: "submitted", decisions: [] } });
    expect(position(raced)).not.toBe(position(before));
    // Work started on this timeout is too early.
    const progress: Call = { name: "mark_working", result: {} };
    expect(workBeforeReplay([...calls, progress])).toEqual(["mark_working"]);

    // The same cursor still holds the events, and only the call after them completes the replay.
    const replay = await second("wait_for_decisions", { reviewId, cursor: saved, timeoutSeconds: 1 });
    expect(replay.events.map(({ kind }: Body) => kind)).toEqual(["cleared", "submitted"]);
    const last = await second("wait_for_decisions", { reviewId, cursor: replay.cursor, timeoutSeconds: 1 });
    expect(last.outcome).toBe("timeout");
    expect(position(last)).toBe(position(replay));
    expect(workBeforeReplay([...calls, progress])).toEqual([]);

    // An unchanged fresh read keeps the replay complete; one that shows another decision needs a new replay.
    await second("get_decisions", { reviewId });
    expect(workBeforeReplay([...calls, progress])).toEqual([]);
    expect(workBeforeReplay([...calls, { name: "get_decisions", result: before }, progress])).toEqual(["mark_working"]);
  });

  it("tells agents to recover a cleared item's hold from where the ask lives, because the review no longer shows it", async () => {
    const first = await session();
    await first("publish_review", { request: request() });
    await decideAndStart(first);
    const started = (await first("wait_for_decisions", { reviewId })).cursor;
    await owner("clear", { itemId: "nightly" });
    const cleared = await first("wait_for_decisions", { reviewId, cursor: started, timeoutSeconds: 1 });
    expect(cleared.events).toMatchObject([{ kind: "cleared", itemId: "nightly" }]);
    await owner("submit", {});
    const submitted = await first("wait_for_decisions", { reviewId, cursor: cleared.cursor, timeoutSeconds: 1 });

    // The agent held the item, saved this cursor and exited. The next session's read and replay show nothing left to do.
    const second = await session();
    const read = await second("get_decisions", { reviewId });
    expect(read).toMatchObject({ decisions: { state: "submitted", decisions: [] }, progress: [] });
    const replay = await second("wait_for_decisions", { reviewId, cursor: submitted.cursor, timeoutSeconds: 1 });
    expect(replay).toMatchObject({ outcome: "timeout", events: [] });
    expect(position(replay)).toBe(position(read));

    // So the skill has to send the agent to the reports before it acts or resolves the ask.
    const recover = "Also recover the holds an earlier session left, before you act on any item or check whether the ask can be resolved";
    expect(skill).toContain(recover);
    expect(skill.indexOf(recover)).toBeGreaterThan(skill.indexOf("When you resume in a new session"));
    expect(skill.indexOf(recover)).toBeLessThan(skill.indexOf("First handle items with `changed` or `cleared` events"));
    expect(skill).toMatch(/Read where the ask lives and hold again every item reported there as held, for a correction or for unverified work, with no later note there that the hold ended/);
    expect(skill).toMatch(/If you cannot read those reports, ask the owner which items are held and do not resolve the ask until they answer/);
    expect(skill).toMatch(/name the item where the ask lives when you hold it, before you save a cursor past the event that led to it, and post there when the hold ends/);
  });

  it("tells agents when a replay is complete and how unverified work is held and released", () => {
    const steps = [
      /call it again with each returned cursor until a call times out with the same `revision`, `state` and decisions \(including each `decidedAt`\) as your read before it/,
      /Only then is the replay complete/,
      /If a call times out and anything differs, call again with the same cursor/,
      /Once the replay is complete, handle those events as described next/,
      /If you cannot verify what it did, report that where the ask lives and hold the item as unverified \(item 2 of the list below\), even when the decision is now cleared/,
      /Rule out or reconcile the effects of every other action first, both before you finish partial work and before you record the current action as applied\. Take the first of these that applies:/,
      /Recheck an item held as unverified when the owner changes or clears the decision, when they answer where the ask lives with what the earlier work did, or when you find new evidence/,
      /repeat this check, using the answer as evidence\. A changed or cleared decision alone does not verify the earlier work/,
      /The hold is released only when you can verify what that work did; for a cleared item, also report any side effects before you end the hold/,
      /read the review once more with `get_decisions`, and replay from your cursor until the replay is complete \(section 3\)/,
      /no item is held, post the summary\. Check those conditions only once the replay after that read is complete, as in the final check above: handle any `changed` or `cleared` event it delivers first, then start again from the read/,
    ];
    for (const step of steps) expect(skill).toMatch(step);
    // The choices are taken in order: the two about other actions come before the two that finish or record the current one.
    const choices = ["If you cannot verify the result, or cannot rule out", "If the effects of an earlier action are present", "If the current action already succeeded", "If only part of it is done", "If you can verify that no action has run"]
      .map((text) => skill.indexOf(text));
    expect(choices).not.toContain(-1);
    expect(choices).toEqual([...choices].sort((a, b) => a - b));
  });

  it("tells agents the resume steps the transcripts above follow", () => {
    const steps = [
      /When you resume in a new session, read the current state with `get_decisions` and act on nothing yet/,
      /with the last cursor you processed and a short `timeoutSeconds`/,
      /every `changed` and `cleared` event from while you were away replays before you act on any decision you read fresh/,
      /Without a saved cursor, compare what you last acted on with the fresh decisions/,
      /In a new session, treat every decided item whose progress is not `applied` as possibly acted on already/,
      /If the progress is `working` and you did not set it in this session, an earlier session stopped before `mark_applied`/,
      /Progress is also empty after a new revision or after the owner changed the decision/,
      /call `mark_applied` without repeating it/,
      /call `mark_working`, do only what remains, call `mark_applied`, and go on to the next item/,
      /already succeeded, call `mark_applied` without repeating it, and go on to the next item/,
      /effects of an earlier action are present, handle the item as a `changed` one: reconcile them before anything else/,
      /If you can verify that no action has run, continue with step 3\. A check that finds no trace but cannot rule one out counts as unverified/,
      /3\. Otherwise call `mark_working`/,
      /until a call times out/,
      /held for a correction you could not reconcile or for earlier work you could not verify/,
    ];
    for (const step of steps) expect(skill).toMatch(step);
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
