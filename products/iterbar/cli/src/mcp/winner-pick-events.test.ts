import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Feedback, FeedbackStatus } from "@iterbar/core";
import { describe, expect, it } from "vitest";
import type { DaemonClient } from "./daemon-client.js";
import { feedbackItem } from "./test-support/feedback.js";
import { registerTools } from "./tools.js";
import { appliedMarker, NOT_APPLIED_MARKER, reconcileSlot, type SlotPicks } from "./winner-picks.js";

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

  /** A status the user sets in the bar. */
  status(id: string, status: FeedbackStatus): void {
    this.items.set(id, { ...this.items.get(id)!, status });
  }

  #reply(id: string, kind: "user" | "agent", text: string): void {
    const item = this.items.get(id)!;
    const reply = { id: `reply-${item.replies.length + 1}-${id}`, author: { kind, name: null }, text, createdAt: new Date(this.#time += 1_000).toISOString() };
    this.items.set(id, { ...item, replies: [...item.replies, reply] });
  }

  userReply(id: string): void {
    this.#reply(id, "user", "r");
  }

  agentReply(id: string, text: string): void {
    this.#reply(id, "agent", text);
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

  /** The first lines of the agent's replies on a pick. */
  markersOf(id: string): string[] {
    return this.items.get(id)!.replies.filter((reply) => reply.author.kind === "agent").map((reply) => reply.text.split("\n")[0]!);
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
  /** After the last read before the applied marker, before the marker is posted. */
  beforeMarker?: (pick: string) => void;
  /** After the pick is recorded done, before clean-up. */
  afterRecord?: (pick: string) => void;
  /** Right before the agent writes the status that ends a reviewed pick. */
  beforeReviewWrite?: (pick: string) => void;
  /** How the agent reads a pick's pending user reply. */
  review?: (pick: string) => "decline" | "correct" | "confirm";
}

/** An agent following the skill's "Collapse to a chosen variant" steps 3 and 4 for the `pricing` slot. */
function runAgent(world: World, hooks: Hooks = {}): void {
  for (let turn = 0; turn < 40; turn += 1) {
    const picks = world.picks();
    // Step 3: the slot renders `applied`, unless it already renders the pick about to be applied.
    const target = picks.applied ?? "Variants";
    if (world.render !== target && !(picks.action === "apply" && picks.next?.variant === world.render)) {
      expect(target === "Variants" || world.code.has(target)).toBe(true);
      world.render = target;
    }
    for (const id of picks.superseded) {
      const status = world.items.get(id)!.status;
      if (status !== "open" && status !== "working" && status !== "needs-info") continue;
      world.agentReply(id, `${NOT_APPLIED_MARKER}\nA later pick decided this one.`);
      world.setStatus(id, "resolved", status);
    }
    const next = picks.next;
    if ((picks.action !== "apply" && picks.action !== "review") || next === null) return;
    const id = next.feedbackId;
    const status = world.items.get(id)!.status;
    if (picks.action === "review") {
      const verdict = hooks.review?.(id) ?? "decline";
      if (verdict === "decline") {
        hooks.beforeReviewWrite?.(id);
        world.agentReply(id, `${NOT_APPLIED_MARKER}\nAs you asked.`);
        world.setStatus(id, "resolved", status);
      } else if (verdict === "correct") {
        world.agentReply(id, "I will not apply this one: choose that variant from the bar.");
        world.setStatus(id, "needs-info", status);
      } else if (world.setStatus(id, "working", status)) {
        world.agentReply(id, "Applying it.");
      }
      continue;
    }
    // Step 4.
    if (!world.setStatus(id, "working", status)) continue;
    const variant = next.variant;
    const edit = world.render !== variant;
    if (edit && !world.code.has(variant)) {
      world.agentReply(id, "The chosen variant's code is no longer there.");
      world.setStatus(id, "needs-info", "working");
      continue;
    }
    const still = (answer: SlotPicks) => answer.action === "apply" && answer.next?.feedbackId === id &&
      world.items.get(id)!.status === "working";
    if (edit) {
      if (!still(world.picks())) continue;
      world.render = variant;
      world.renderEdits += 1;
    }
    hooks.afterRender?.(id);
    if (!still(world.picks())) continue;
    const read = world.items.get(id)!.replies.length;
    hooks.beforeMarker?.(id);
    const marker = appliedMarker(variant);
    if (world.markersOf(id).filter((line) => line === marker || line === NOT_APPLIED_MARKER).at(-1) !== marker) {
      world.agentReply(id, `${marker}\nsrc/Pricing.tsx`);
      if (world.items.get(id)!.replies.slice(read, -1).some((reply) => reply.author.kind === "user")) {
        const verdict = hooks.review?.(id) ?? "decline";
        if (verdict === "decline") {
          world.agentReply(id, `${NOT_APPLIED_MARKER}\nAs you asked.`);
          world.setStatus(id, "resolved", "working");
          continue;
        }
        if (verdict === "correct") {
          world.agentReply(id, "I will not apply this one: choose that variant from the bar.");
          world.setStatus(id, "needs-info", "working");
          continue;
        }
      }
    }
    if (!world.setStatus(id, "done", "working")) {
      const now = world.items.get(id)!.status;
      if (now !== "done" && now !== "resolved") world.agentReply(id, `${NOT_APPLIED_MARKER}\nYou withdrew it.`);
      continue;
    }
    hooks.afterRecord?.(id);
    const after = world.picks();
    if (after.appliedBy !== id || after.next !== null) continue;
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

  it("counts a comment the agent names as a pick, on any of the slot's pages, and reads every other comment first", () => {
    const comment = { ...feedbackItem("comment-1", BASE + 1_000), pageUrl: "http://localhost:5173/?ref=mail" };
    const other = feedbackItem("comment-2", BASE + 2_000);
    const elsewhere = { ...feedbackItem("comment-3", BASE + 3_000), pageUrl: "http://localhost:5173/about" };
    const items = [comment, other, elsewhere];
    const pages = [PAGE, comment.pageUrl];
    const commentPicks = [{ feedbackId: "comment-1", variant: "v3" }];
    // A comment on the slot's pages the agent has not classified may be a pick: it is read before anything is applied.
    expect(reconcileSlot(items, "pricing", pages, commentPicks)).toMatchObject({ action: "read", unread: ["comment-2"] });
    const picks = reconcileSlot(items, "pricing", pages, commentPicks, ["comment-2"]);
    expect(picks).toMatchObject({ action: "apply", unread: [], next: { feedbackId: "comment-1", source: "comment", variant: "v3" } });
    expect(picks.events).toHaveLength(1);
  });

  it("keeps an applied pick applied when the user archives it after it is recorded, and cleans up", () => {
    const world = new World();
    const only = world.pick("v2");
    runAgent(world, { afterRecord: (id) => world.status(id, "archived") });
    expect(world.picks()).toMatchObject({ applied: "v2", appliedBy: only, next: null, action: "none" });
    expect([world.render, world.code]).toEqual(["v2", new Set(["v2"])]);
  });

  it("puts back the render when the only pick is withdrawn while the agent records it, and never counts it applied", () => {
    const world = new World();
    const only = world.pick("v2");
    // The user archives it after the applied marker is posted, before `done` is written.
    runAgent(world, { beforeMarker: (id) => { world.items.set(id, { ...world.items.get(id)!, status: "archived" }); } });
    expect(world.markersOf(only).at(-1)).toBe(NOT_APPLIED_MARKER);
    expect(world.picks()).toMatchObject({ applied: null, events: [{ state: "withdrawn" }] });
    expect([world.render, world.code]).toEqual(["Variants", new Set(["v1", "v2", "v3"])]);
    expect(world.writesFor(only)).toEqual(["working"]);
  });

  it("puts back an unrecorded render edit after a restart whose only pick was withdrawn meanwhile", () => {
    const world = new World();
    const only = world.pick("v2");
    // A session claimed it and edited the render, then stopped; the user archived it before the next session.
    world.status(only, "archived");
    world.render = "v2";
    runAgent(world);
    expect([world.render, world.code, world.writes]).toEqual(["Variants", new Set(["v1", "v2", "v3"]), []]);
  });

  it("puts back the render when the newer pick is withdrawn mid-collapse and the older one waits for the user", () => {
    const world = new World();
    const older = world.pick("v1");
    world.status(older, "needs-info");
    const newer = world.pick("v2");
    runAgent(world, { afterRender: (id) => world.status(id, "archived") });
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: older } });
    expect(world.render).toBe("Variants");
    expect(world.writesFor(newer)).toEqual(["working"]);
  });

  it("does not apply a pick the user marked done in the bar, and keeps the older pick eligible", () => {
    const world = new World();
    const older = world.pick("v1");
    const newer = world.pick("v2");
    world.status(newer, "done");
    expect(world.picks()).toMatchObject({ applied: null, superseded: [], next: { feedbackId: older } });
    expect(world.picks().events[1]).toMatchObject({ state: "closed" });
    runAgent(world);
    expect(world.render).toBe("v1");
    expect(world.writesFor(newer)).toEqual([]);
  });

  it("waits, without applying the fallback, when the user's reply names another variant", () => {
    const world = new World();
    const older = world.pick("v1");
    const newer = world.pick("v2");
    world.userReply(newer);
    runAgent(world, { review: () => "correct" });
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: newer }, fallback: [older] });
    expect([world.render, world.code, world.writesFor(older)]).toEqual(["Variants", new Set(["v1", "v2", "v3"]), []]);
    // The user then picks v3 from the bar: it is applied, and the two earlier picks are closed.
    const corrected = world.pick("v3");
    runAgent(world);
    expect(world.render).toBe("v3");
    expect(world.writesFor(corrected)).toEqual(["working", "done"]);
    expect([world.items.get(older)!.status, world.items.get(newer)!.status]).toEqual(["resolved", "resolved"]);
  });

  it("applies a pick waiting for the user once their reply confirms it", () => {
    const world = new World();
    const waiting = world.pick("v2");
    world.status(waiting, "needs-info");
    world.userReply(waiting);
    runAgent(world, { review: () => "confirm" });
    expect(world.render).toBe("v2");
    // Claimed from needs-info when the reply is confirmed, then claimed again (a no-op check) as step 4 starts.
    expect(world.writesFor(waiting)).toEqual(["working", "working", "done"]);
  });

  it("does not record a pick applied when a user reply that declines it arrives before the record", () => {
    const world = new World();
    const only = world.pick("v2");
    runAgent(world, { beforeMarker: (id) => world.userReply(id) });
    expect(world.markersOf(only).slice(-2)).toEqual([appliedMarker("v2"), NOT_APPLIED_MARKER]);
    expect(world.picks()).toMatchObject({ applied: null, events: [{ state: "closed" }] });
    expect([world.render, world.code]).toEqual(["Variants", new Set(["v1", "v2", "v3"])]);
  });

  it("finishes a pick whose session stopped after the applied marker, without a second marker or render edit", () => {
    const world = new World();
    const only = world.pick("v2");
    world.status(only, "working");
    world.render = "v2";
    world.agentReply(only, `${appliedMarker("v2")}\nsrc/Pricing.tsx`);
    runAgent(world);
    expect(world.markersOf(only).filter((line) => line === appliedMarker("v2"))).toHaveLength(1);
    expect([world.renderEdits, world.writesFor(only), world.code]).toEqual([0, ["working", "done"], new Set(["v2"])]);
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
