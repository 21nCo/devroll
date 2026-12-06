import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Feedback, FeedbackStatus } from "@iterbar/core";
import { describe, expect, it } from "vitest";
import type { DaemonClient } from "./daemon-client.js";
import { feedbackItem } from "./test-support/feedback.js";
import { registerTools } from "./tools.js";
import { reconcileSlot, type SlotPicks } from "./winner-picks.js";

const PAGE = "http://localhost:5173/";
const BASE = Date.parse("2026-12-07T10:00:00.000Z");

/** The store, one app's slot, and the writes the agent makes: what the acceptance cases observe. */
class World {
  readonly items = new Map<string, Feedback>();
  /** What the `pricing` slot renders: "Variants", or one variant rendered directly. */
  render = "Variants";
  /** Variants whose code is in the app. */
  code = new Set(["v1", "v2", "v3"]);
  readonly writes: { id: string; status: FeedbackStatus }[] = [];
  renderEdits = 0;
  #time = BASE;

  pick(variant: string, options: { slot?: string; at?: number; id?: string; batch?: [string, number] } = {}): string {
    const id = options.id ?? `pick-${this.items.size + 1}`;
    const at = options.at ?? (this.#time += 1_000);
    this.items.set(id, {
      ...feedbackItem(id, at), kind: "choose_variant", text: "", choice: { slot: options.slot ?? "pricing", variant },
      ...(options.batch ? { batchId: options.batch[0], batchIndex: options.batch[1] } : {}),
    } as Feedback);
    return id;
  }

  status(id: string, status: FeedbackStatus): void {
    this.items.set(id, { ...this.items.get(id)!, status });
  }

  userReply(id: string): void {
    const item = this.items.get(id)!;
    const reply = { id: `reply-${item.replies.length + 1}-${id}`, author: { kind: "user" as const, name: null }, text: "r", createdAt: new Date(this.#time += 1_000).toISOString() };
    this.items.set(id, { ...item, replies: [...item.replies, reply] });
  }

  /** set_status with expectedStatus: as the store does it, in one write. */
  setStatus(id: string, status: FeedbackStatus, expected: FeedbackStatus): boolean {
    const item = this.items.get(id)!;
    if (item.status !== expected) return false;
    this.status(id, status);
    this.writes.push({ id, status });
    return true;
  }

  writesFor(id: string): FeedbackStatus[] {
    return this.writes.filter((write) => write.id === id).map((write) => write.status);
  }

  picks(): SlotPicks {
    // Repeated delivery and arrival order never change the answer.
    const items = [...this.items.values()];
    return reconcileSlot([...items].reverse().concat(items), "pricing", [PAGE]);
  }
}

interface Hooks {
  /** After the render edit, before the pick is recorded. */
  afterRender?: (pick: string) => void;
  /** After the pick is recorded done, before clean-up. */
  afterRecord?: (pick: string) => void;
  /** Right before the agent writes the status that ends a reviewed pick. */
  beforeReviewWrite?: (pick: string) => void;
  /** How the agent reads a pick's pending user reply. */
  review?: (pick: string) => "decline" | "confirm";
}

/** An agent following the skill's "Collapse to a chosen variant" steps 3 and 4 for the `pricing` slot. */
function runAgent(world: World, hooks: Hooks = {}): void {
  let restore: string | null = null;
  for (let turn = 0; turn < 30; turn += 1) {
    const picks = world.picks();
    for (const id of picks.superseded) {
      const status = world.items.get(id)!.status;
      if (status === "open" || status === "working" || status === "needs-info") world.setStatus(id, "resolved", status);
    }
    const next = picks.next;
    if (picks.action === "none" || picks.action === "close" || picks.action === "clarify" || next === null) {
      if (picks.action !== "clarify" && restore !== null && picks.next === null) world.render = restore;
      return;
    }
    if (picks.action === "review") {
      const verdict = hooks.review?.(next.feedbackId) ?? "decline";
      const status = world.items.get(next.feedbackId)!.status;
      if (verdict === "decline") {
        hooks.beforeReviewWrite?.(next.feedbackId);
        world.setStatus(next.feedbackId, "resolved", status);
        continue;
      }
      const reply = { id: `agent-${turn}`, author: { kind: "agent" as const, name: null }, text: "a", createdAt: new Date(BASE).toISOString() };
      world.items.set(next.feedbackId, { ...world.items.get(next.feedbackId)!, replies: [...world.items.get(next.feedbackId)!.replies, reply] });
      continue;
    }
    const id = next.feedbackId;
    if (!world.setStatus(id, "working", world.items.get(id)!.status)) continue;
    const variant = next.variant;
    const edit = world.render !== variant;
    if (edit && !world.code.has(variant)) {
      world.setStatus(id, "needs-info", "working");
      continue;
    }
    const still = (answer: SlotPicks) => answer.action === "apply" && answer.next?.feedbackId === id &&
      world.items.get(id)!.status === "working";
    if (edit) {
      if (!still(world.picks())) continue;
      restore ??= world.render;
      world.render = variant;
      world.renderEdits += 1;
    }
    hooks.afterRender?.(id);
    if (!still(world.picks()) || !world.setStatus(id, "done", "working")) continue;
    restore = null;
    hooks.afterRecord?.(id);
    if (world.picks().next !== null) continue;
    world.code = new Set([variant]);
  }
  throw new Error("the agent did not settle");
}

describe("winner picks: one ordered history per slot", () => {
  it("applies a correction as the next pick while the earlier variant's code is still there, once", () => {
    const world = new World();
    const first = world.pick("v2");
    let correction = "";
    // The user corrects the pick to v3 after v2 is recorded, before the clean-up deletes v3's code.
    runAgent(world, { afterRecord: (id) => { if (id === first) correction = world.pick("v3"); } });
    expect(world.render).toBe("v3");
    expect(world.writesFor(first)).toEqual(["working", "done"]);
    expect(world.writesFor(correction)).toEqual(["working", "done"]);
    expect(world.code).toEqual(new Set(["v3"]));
    expect(world.picks()).toMatchObject({ applied: "v3", next: null, action: "none" });
    // The correction delivered again changes nothing.
    const writes = world.writes.length;
    runAgent(world);
    expect([world.writes.length, world.renderEdits]).toEqual([writes, 2]);
  });

  it("asks rather than edits for a correction whose variant's code is gone", () => {
    const world = new World();
    world.pick("v2");
    runAgent(world);
    expect(world.code).toEqual(new Set(["v2"]));
    const late = world.pick("v3");
    runAgent(world);
    expect([world.render, world.renderEdits]).toEqual(["v2", 1]);
    expect(world.writesFor(late)).toEqual(["working", "needs-info"]);
    expect(world.picks().action).toBe("clarify");
  });

  it("keeps a declined pick archived when the user archives it before the decline is written, and applies a newer pick", () => {
    const world = new World();
    const declined = world.pick("v2");
    world.userReply(declined);
    let newer = "";
    runAgent(world, {
      beforeReviewWrite: (id) => {
        world.status(id, "archived");
        newer = world.pick("v3");
      },
    });
    expect(world.items.get(declined)!.status).toBe("archived");
    expect(world.writesFor(declined)).toEqual([]);
    expect(world.render).toBe("v3");
    expect(world.writesFor(newer)).toEqual(["working", "done"]);
    // An immediate retry, and a restart, write nothing more for it.
    const writes = world.writes.length;
    runAgent(world);
    // A restart: a new session starts from the same store and code.
    runAgent(world);
    expect(world.writes.length).toBe(writes);
    expect(world.items.get(declined)!.status).toBe("archived");
  });

  it("leaves the older pick in order when the newer one is declined", () => {
    const world = new World();
    const older = world.pick("v1");
    const newer = world.pick("v2");
    world.userReply(newer);
    expect(world.picks()).toMatchObject({ action: "review", next: { feedbackId: newer }, fallback: [older] });
    runAgent(world);
    expect(world.writesFor(newer)).toEqual(["resolved"]);
    expect(world.render).toBe("v1");
    expect(world.writesFor(older)).toEqual(["working", "done"]);
  });

  it("records a pick of the variant already shown once, with no render edit", () => {
    const world = new World();
    world.pick("v2");
    runAgent(world);
    const again = world.pick("v2");
    runAgent(world);
    expect([world.render, world.renderEdits]).toEqual(["v2", 1]);
    expect(world.writesFor(again)).toEqual(["working", "done"]);
  });

  it("records a pick sent again in the same batch place of the variant already shown, and closes the replaced copy", () => {
    const world = new World();
    world.render = "v2";
    const copy = world.pick("v1", { batch: ["batch-1", 0] });
    const resent = world.pick("v2", { batch: ["batch-1", 0] });
    expect(world.picks()).toMatchObject({ next: { feedbackId: resent }, superseded: [copy] });
    expect(world.picks().events[0]).toMatchObject({ state: "replaced", replacedBy: resent });
    runAgent(world);
    expect(world.writesFor(copy)).toEqual(["resolved"]);
    expect(world.writesFor(resent)).toEqual(["working", "done"]);
    expect(world.renderEdits).toBe(0);
  });

  it("resumes with the older pick when the newer one is withdrawn mid-collapse, and never marks the withdrawn one applied", () => {
    const world = new World();
    const older = world.pick("v1");
    const newer = world.pick("v2");
    runAgent(world, {
      afterRender: (id) => {
        if (id !== newer) return;
        expect(world.code).toEqual(new Set(["v1", "v2", "v3"]));
        world.status(newer, "archived");
      },
    });
    expect(world.writesFor(newer)).toEqual(["working"]);
    expect(world.items.get(newer)!.status).toBe("archived");
    expect(world.render).toBe("v1");
    expect(world.writesFor(older)).toEqual(["working", "done"]);
    expect(world.code.has("v1")).toBe(true);
  });

  it("puts back what the slot rendered when its only pick is withdrawn before it is recorded", () => {
    const world = new World();
    const only = world.pick("v2");
    runAgent(world, { afterRender: (id) => world.status(id, "archived") });
    expect(world.render).toBe("Variants");
    expect(world.code).toEqual(new Set(["v1", "v2", "v3"]));
    expect(world.writesFor(only)).toEqual(["working"]);
  });

  it("keeps two slots apart, orders tied picks by id, preserves completed decisions and leaves ambiguity untouched", () => {
    const world = new World();
    world.pick("v3", { slot: "hero" });
    const tieB = world.pick("v2", { id: "pick-b", at: BASE + 50_000 });
    const tieA = world.pick("v1", { id: "pick-a", at: BASE + 50_000 });
    expect(world.picks()).toMatchObject({ next: { feedbackId: tieB }, fallback: [tieA] });
    expect(world.picks().events.map((event) => event.feedbackId)).toEqual([tieA, tieB]);
    runAgent(world);
    expect(world.render).toBe("v2");
    // The older tied pick is decided by the applied one.
    expect(world.writesFor(tieA)).toEqual(["resolved"]);
    const writes = world.writes.length;
    runAgent(world);
    expect(world.writes.length).toBe(writes);
    // A pick waiting for the user leaves the code as it is, with an eligible pick behind it.
    const eligible = world.pick("v2", { at: BASE + 60_000 });
    const waiting = world.pick("v1", { at: BASE + 61_000 });
    world.status(waiting, "needs-info");
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: waiting }, fallback: [eligible] });
    runAgent(world);
    expect([world.render, world.renderEdits, world.writes.length]).toEqual(["v2", 1, writes]);
    expect(reconcileSlot([...world.items.values()], "hero", [PAGE])).toMatchObject({ action: "apply", next: { variant: "v3" } });
  });

  it("counts a comment the agent names as a pick, on any of the slot's pages", () => {
    const comment = { ...feedbackItem("comment-1", BASE + 1_000), pageUrl: "http://localhost:5173/?ref=mail" };
    const ignored = feedbackItem("comment-2", BASE + 2_000);
    const picks = reconcileSlot([comment, ignored], "pricing", [PAGE, comment.pageUrl], [{ feedbackId: "comment-1", variant: "v3" }]);
    expect(picks).toMatchObject({ action: "apply", next: { feedbackId: "comment-1", source: "comment", variant: "v3" } });
    expect(picks.events).toHaveLength(1);
  });
});

describe("get_slot_picks", () => {
  it("answers from one listing with the slot's history and next pick", async () => {
    const world = new World();
    const older = world.pick("v1");
    const newer = world.pick("v2");
    world.pick("v3", { slot: "hero" });
    const daemon = { listFeedback: async () => [...world.items.values()] } as unknown as DaemonClient;
    const server = new McpServer({ name: "iterbar", version: "0.0.0" });
    registerTools({ server, client: daemon, closing: new AbortController().signal, heartbeatMs: 60_000, onError: (error) => { throw error; } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "winner-picks-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = (await client.callTool({ name: "get_slot_picks", arguments: { slot: "pricing", pageUrls: [PAGE] } })) as CallToolResult;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ slot: "pricing", action: "apply", applied: null, next: { feedbackId: newer, variant: "v2" }, fallback: [older] });
      const refused = (await client.callTool({ name: "get_slot_picks", arguments: { slot: "pricing", pageUrls: [] } })) as CallToolResult;
      expect(refused.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
