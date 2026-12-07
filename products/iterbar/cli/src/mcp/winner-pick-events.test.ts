import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Feedback, FeedbackStatus } from "@iterbar/core";
import { describe, expect, it } from "vitest";
import type { DaemonClient } from "./daemon-client.js";
import { feedbackItem } from "./test-support/feedback.js";
import { registerTools } from "./tools.js";
import { CLEANED_UP_MARKER, CLEANUP_QUESTION, markerLine, readLine, reconcileSlot, type CommentPick, type SlotPicks } from "./winner-picks.js";

const PAGE = "http://localhost:5173/";
const BASE = Date.parse("2026-12-07T10:00:00.000Z");
const SLOT = "pricing";
const rendering = (variant: string) => markerLine("rendering", variant, SLOT);
const applied = (variant: string) => markerLine("applied", variant, SLOT);
const notApplying = (variant: string) => markerLine("not-applying", variant, SLOT);
const asking = (variant: string) => markerLine("asking", variant, SLOT);
const putBack = (variant: string) => markerLine("put-back", variant, SLOT);

/** The store, one app's slot, and the writes the agent makes: what the acceptance cases observe. */
class World {
  readonly items = new Map<string, Feedback>();
  /** What the `pricing` slot renders: "Variants", or one variant rendered directly. */
  render = "Variants";
  /** Variants whose code is in the app. */
  code = new Set(["v1", "v2", "v3"]);
  readonly writes: { id: string; status: FeedbackStatus }[] = [];
  renderEdits = 0;
  /** What the agent passes to get_slot_picks. */
  readonly commentPicks: CommentPick[] = [];
  readonly readComments: string[] = [];
  #time = BASE;

  #now(at?: number): number {
    return at ?? (this.#time += 1_000);
  }

  pick(variant: string, options: { slot?: string; at?: number; id?: string; batch?: [string, number] } = {}): string {
    const id = options.id ?? `pick-${this.items.size + 1}`;
    this.items.set(id, {
      ...feedbackItem(id, this.#now(options.at)), kind: "choose_variant", text: "", choice: { slot: options.slot ?? SLOT, variant },
      ...(options.batch ? { batchId: options.batch[0], batchIndex: options.batch[1] } : {}),
    } as Feedback);
    return id;
  }

  comment(): string {
    const id = `comment-${this.items.size + 1}`;
    this.items.set(id, feedbackItem(id, this.#now()));
    return id;
  }

  /** A status the user sets in the bar. */
  status(id: string, status: FeedbackStatus): void {
    this.items.set(id, { ...this.items.get(id)!, status });
  }

  #reply(id: string, kind: "user" | "agent", text: string): string {
    const item = this.items.get(id)!;
    const reply = { id: `reply-${item.replies.length + 1}-${id}`, author: { kind, name: null }, text, createdAt: new Date(this.#now()).toISOString() };
    this.items.set(id, { ...item, replies: [...item.replies, reply] });
    return reply.id;
  }

  userReply(id: string, text = "r"): string {
    return this.#reply(id, "user", text);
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

  /** An agent reply that answers the user replies it read: it names the newest in a "Read up to reply" line. */
  answer(id: string, firstLine: string, text: string): void {
    const newest = [...this.items.get(id)!.replies].reverse().find((reply) => reply.author.kind === "user");
    this.agentReply(id, `${firstLine}\n${text}${newest ? `\n${readLine(newest.id)}` : ""}`);
  }

  /** What the agent's newest Rendering reply on a pick names on its Before: line. */
  beforeOf(id: string): string {
    const reply = [...this.items.get(id)!.replies].reverse().find((entry) => entry.author.kind === "agent" && entry.text.startsWith("Rendering"));
    return reply!.text.split("\n")[1]!.replace("Before: ", "");
  }

  picks(): SlotPicks {
    // Repeated delivery and arrival order never change the answer.
    const items = [...this.items.values()];
    return reconcileSlot([...items].reverse().concat(items), SLOT, [PAGE], this.commentPicks, this.readComments);
  }
}

interface Hooks {
  /** After the render edit, before the pick is recorded. */
  afterRender?: (pick: string) => void;
  /** After the last read before `done` is written. */
  beforeDone?: (pick: string) => void;
  /** After `done` is written, before the Applied line. */
  beforeApplied?: (pick: string) => void;
  /** After the pick is recorded applied, before clean-up. */
  afterRecord?: (pick: string) => void;
  /** Right before the agent writes the status that ends a reviewed pick. */
  beforeReviewWrite?: (pick: string) => void;
  /** How the agent reads a pick's pending user reply. */
  review?: (pick: string) => "decline" | "correct" | "confirm";
  /** Whether the session stops right after holding an unrecorded pick, before its reply. */
  stopAfterHold?: (pick: string) => boolean;
  /** Right before the agent deletes the discarded variants' code. */
  beforeDelete?: (pick: string) => void;
  /** The user's answer to the clean-up question, or null for none yet; "yes" by default. */
  cleanupAnswer?: (pick: string) => string | null;
  /** How the agent reads an unread comment: the variant it picks for the slot, or null. */
  classify?: (comment: string) => string | null;
}

/** An agent following the skill's "Collapse to a chosen variant" steps 3 and 4 for the `pricing` slot. */
function runAgent(world: World, hooks: Hooks = {}): void {
  for (let turn = 0; turn < 40; turn += 1) {
    const picks = world.picks();
    let wrote = false;
    // Step 3: put back render edits never recorded, unless the pick is still being applied.
    for (const id of picks.unrecorded) {
      if (id === picks.next?.feedbackId && (picks.action === "apply" || picks.action === "read")) continue;
      const event = picks.events.find((entry) => entry.feedbackId === id)!;
      const status = world.items.get(id)!.status;
      // The status first: a stop before the reply leaves the pick waiting, and still unrecorded.
      if (status === "done" || status === "resolved") world.setStatus(id, "needs-info", status);
      if (hooks.stopAfterHold?.(id)) return;
      const before = world.beforeOf(id);
      if (world.render === event.variant) {
        expect(before === "Variants" || world.code.has(before)).toBe(true);
        world.render = before;
      }
      const waiting = world.items.get(id)!.status === "needs-info";
      // This reply answers no user reply: it has no "Read up to reply" line.
      world.agentReply(id, `${putBack(event.variant)}\nI put the render back.${waiting ? ` Do you still want ${event.variant}?` : ""}`);
      wrote = true;
    }
    for (const id of picks.superseded) {
      const status = world.items.get(id)!.status;
      if (status !== "open" && status !== "working" && status !== "needs-info") continue;
      const event = picks.events.find((entry) => entry.feedbackId === id)!;
      if (world.setStatus(id, "resolved", status)) world.agentReply(id, `${notApplying(event.variant)}\nA later pick decided this one.`);
      wrote = true;
    }
    if (wrote) continue;
    if (picks.action === "read") {
      for (const id of picks.unread) {
        const variant = hooks.classify?.(id) ?? null;
        if (variant === null && world.readComments.includes(id)) world.agentReply(id, "Answered.");
        else if (variant === null) world.readComments.push(id);
        else {
          // A reply that makes a closed comment a pick reopens it, and orders it by that reply.
          const item = world.items.get(id)!;
          const reply = [...item.replies].reverse().find((entry) => entry.author.kind === "user");
          if (item.status === "done" || item.status === "resolved") world.setStatus(id, "working", item.status);
          world.commentPicks.push({ feedbackId: id, variant, ...(reply ? { replyId: reply.id } : {}) });
        }
      }
      continue;
    }
    if (picks.action === "none" || picks.action === "close") {
      const appliedBy = picks.appliedBy!;
      if (picks.cleanup === null || picks.cleanup === "await") return;
      if (picks.cleanup === "ask") {
        world.agentReply(appliedBy, `${CLEANUP_QUESTION}\nThe other variants' components.`);
        // The user answers yes unless a test says otherwise.
        const answer = hooks.cleanupAnswer === undefined ? "yes" : hooks.cleanupAnswer(appliedBy);
        if (answer !== null) world.userReply(appliedBy, answer);
        continue;
      }
      const reply = world.items.get(appliedBy)!.replies.find((entry) => entry.id === picks.cleanupReply)!;
      if (reply.text !== "yes") {
        world.answer(appliedBy, "Keeping them.", "As you asked.");
        continue;
      }
      hooks.beforeDelete?.(appliedBy);
      // Right before the deletion: the same applied pick, nothing new to handle, and that same yes as the newest reply.
      const again = world.picks();
      if (again.appliedBy !== appliedBy || (again.action !== "none" && again.action !== "close") ||
        again.cleanup !== "answered" || again.cleanupReply !== picks.cleanupReply) continue;
      world.code = new Set([picks.applied!]);
      world.answer(appliedBy, CLEANED_UP_MARKER, "Removed the other variants.");
      continue;
    }
    const next = picks.next;
    if ((picks.action !== "apply" && picks.action !== "review") || next === null) return;
    const id = next.feedbackId;
    const status = world.items.get(id)!.status;
    if (picks.action === "review") {
      const verdict = hooks.review?.(id) ?? "decline";
      // The status first: a stop before the answer never leaves the pick eligible.
      if (verdict === "decline") {
        hooks.beforeReviewWrite?.(id);
        if (world.setStatus(id, "resolved", status)) world.answer(id, notApplying(next.variant), "As you asked.");
      } else if (verdict === "correct") {
        if (world.setStatus(id, "needs-info", status)) world.answer(id, asking(next.variant), "Choose that variant from the bar.");
      } else if (world.setStatus(id, "working", status)) {
        world.answer(id, "Applying it.", "You confirmed it.");
      }
      continue;
    }
    // Step 4.
    if (!world.setStatus(id, "working", status)) continue;
    const variant = next.variant;
    const edit = world.render !== variant;
    if (edit && !world.code.has(variant)) {
      if (world.setStatus(id, "needs-info", "working")) world.agentReply(id, `${asking(variant)}\nIts code is no longer there.`);
      continue;
    }
    const still = (answer: SlotPicks) => answer.action === "apply" && answer.next?.feedbackId === id &&
      world.items.get(id)!.status === "working";
    if (!still(world.picks())) continue;
    if (world.markersOf(id).filter((line) => line !== "Applying it.").at(-1) !== rendering(variant)) {
      world.agentReply(id, `${rendering(variant)}\nBefore: ${world.render}`);
      if (!still(world.picks())) continue;
    }
    if (edit) {
      world.render = variant;
      world.renderEdits += 1;
    }
    hooks.afterRender?.(id);
    if (!still(world.picks())) continue;
    hooks.beforeDone?.(id);
    if (!world.setStatus(id, "done", "working")) continue;
    hooks.beforeApplied?.(id);
    world.agentReply(id, `${applied(variant)}\nsrc/Pricing.tsx`);
    if (world.picks().appliedBy !== id) continue;
    hooks.afterRecord?.(id);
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
    // The user archives it after the render edit is verified, right before `done` is written.
    runAgent(world, { beforeDone: (id) => world.status(id, "archived") });
    expect(world.markersOf(only)).toEqual([rendering("v2"), putBack("v2")]);
    expect(world.picks()).toMatchObject({ applied: null, events: [{ state: "withdrawn" }] });
    expect([world.render, world.code]).toEqual(["Variants", new Set(["v1", "v2", "v3"])]);
    expect(world.writesFor(only)).toEqual(["working"]);
  });

  it("puts back an unrecorded render edit after a restart whose only pick was withdrawn meanwhile", () => {
    const world = new World();
    const only = world.pick("v2");
    // A session claimed it and edited the render, then stopped; the user archived it before the next session.
    world.status(only, "working");
    world.agentReply(only, `${rendering("v2")}\nBefore: Variants`);
    world.render = "v2";
    world.status(only, "archived");
    runAgent(world);
    expect([world.render, world.code, world.writes]).toEqual(["Variants", new Set(["v1", "v2", "v3"]), []]);
    expect(world.markersOf(only)).toEqual([rendering("v2"), putBack("v2")]);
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
    runAgent(world, { beforeDone: (id) => world.userReply(id) });
    // Its Applied line came after the unread decline, so it does not count: the render is put back, then the decline read.
    expect(world.markersOf(only)).toEqual([rendering("v2"), applied("v2"), putBack("v2"), notApplying("v2")]);
    expect(world.picks()).toMatchObject({ applied: null, events: [{ state: "closed" }] });
    expect([world.render, world.code]).toEqual(["Variants", new Set(["v1", "v2", "v3"])]);
  });

  it("puts back a pick whose session stopped after recording it done but before its Applied line, and asks before any older pick", () => {
    const world = new World();
    const older = world.pick("v1");
    const only = world.pick("v2");
    world.agentReply(only, `${rendering("v2")}\nBefore: Variants`);
    world.render = "v2";
    // Done without the Applied line proves nothing: the user may have marked it, or a decline may be unread.
    world.status(only, "done");
    expect(world.picks()).toMatchObject({ applied: null, unrecorded: [only], events: [{}, { state: "closed" }] });
    runAgent(world);
    expect(world.markersOf(only)).toEqual([rendering("v2"), putBack("v2")]);
    // It waits for the user in front of the older pick: nothing is applied or deleted meanwhile.
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: only }, fallback: [older] });
    expect([world.render, world.writes, world.code]).toEqual(["Variants", [{ id: only, status: "needs-info" }], new Set(["v1", "v2", "v3"])]);
  });

  it("keeps the held pick in front of the older picks when the session stops before its reply", () => {
    const world = new World();
    const older = world.pick("v1");
    const only = world.pick("v2");
    world.agentReply(only, `${rendering("v2")}\nBefore: Variants`);
    world.render = "v2";
    world.status(only, "done");
    runAgent(world, { stopAfterHold: () => true });
    expect(world.picks()).toMatchObject({ unrecorded: [only], next: { feedbackId: only }, action: "clarify" });
    // The restart finishes the reply and still applies nothing.
    runAgent(world);
    expect(world.markersOf(only)).toEqual([rendering("v2"), putBack("v2")]);
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: only }, fallback: [older] });
    expect([world.render, world.code, world.writesFor(older)]).toEqual(["Variants", new Set(["v1", "v2", "v3"]), []]);
  });

  it("never records a pick the user marks Done while the agent verifies it", () => {
    const world = new World();
    const only = world.pick("v2");
    runAgent(world, { beforeDone: (id) => world.status(id, "done") });
    expect(world.markersOf(only)).toEqual([rendering("v2"), putBack("v2")]);
    expect(world.picks()).toMatchObject({ applied: null, action: "clarify" });
    expect([world.render, world.code]).toEqual(["Variants", new Set(["v1", "v2", "v3"])]);
  });

  it("keeps a pick a reply made in its place after a restart, from its own Applied line", () => {
    const world = new World();
    const asked = world.comment();
    world.status(asked, "needs-info");
    const bar = world.pick("v2");
    world.agentReply(bar, `${rendering("v2")}\nBefore: Variants`);
    world.status(bar, "done");
    world.agentReply(bar, `${applied("v2")}\nsrc/Pricing.tsx`);
    const answer = world.userReply(asked);
    world.agentReply(asked, `${markerLine("rendering", "v3", SLOT, answer)}\nBefore: v2\n${readLine(answer)}`);
    world.status(asked, "done");
    world.agentReply(asked, `${markerLine("applied", "v3", SLOT, answer)}\nsrc/Pricing.tsx`);
    world.render = "v3";
    // A new session, with no commentPicks: the comment pick is ordered by the reply its lines name.
    expect(world.commentPicks).toEqual([]);
    expect(world.picks()).toMatchObject({ applied: "v3", appliedBy: asked, cleanup: "ask", action: "none" });
    runAgent(world);
    expect([world.render, world.code]).toEqual(["v3", new Set(["v3"])]);
  });

  it("reads a comment again when a user reply in it is unanswered, even if it was read before", () => {
    const world = new World();
    world.pick("v2");
    const comment = world.comment();
    world.readComments.push(comment);
    expect(world.picks()).toMatchObject({ action: "apply", unread: [] });
    world.userReply(comment);
    expect(world.picks()).toMatchObject({ action: "read", unread: [comment] });
  });

  it("resumes the clean-up of an applied pick after a restart", () => {
    const world = new World();
    const only = world.pick("v2");
    world.agentReply(only, `${rendering("v2")}\nBefore: Variants`);
    world.agentReply(only, `${applied("v2")}\nsrc/Pricing.tsx`);
    world.render = "v2";
    world.status(only, "done");
    expect(world.picks()).toMatchObject({ appliedBy: only, cleanup: "ask", action: "none" });
    runAgent(world);
    expect([world.code, world.picks().cleanup]).toEqual([new Set(["v2"]), null]);
  });

  it("leaves a render the history does not explain, such as an earlier collapse, and puts back only its own edits", () => {
    const world = new World();
    // A slot collapsed to v1 before these records existed: its pick is done with no Rendering line.
    const legacy = world.pick("v1");
    world.status(legacy, "done");
    world.render = "v1";
    runAgent(world);
    expect([world.render, world.writes]).toEqual(["v1", []]);
    const newer = world.pick("v2");
    runAgent(world, { afterRender: (id) => world.status(id, "archived") });
    expect(world.beforeOf(newer)).toBe("v1");
    expect([world.render, world.code]).toEqual(["v1", new Set(["v1", "v2", "v3"])]);
  });

  it("reads a new comment without undoing the render edit, and keeps a comment that picks another variant from being cleaned up", () => {
    const world = new World();
    const first = world.pick("v2");
    let unrelated = "";
    runAgent(world, { afterRender: (id) => { if (id === first && unrelated === "") unrelated = world.comment(); } });
    expect(world.readComments).toEqual([unrelated]);
    expect([world.render, world.renderEdits, world.code]).toEqual(["v2", 1, new Set(["v2"])]);
    // A comment picking v3 arrives right after the next pick is recorded: it is read before anything is deleted.
    const other = new World();
    const recorded = other.pick("v2");
    let late = "";
    runAgent(other, {
      afterRecord: (id) => { if (id === recorded) late = other.comment(); },
      classify: (id) => (id === late ? "v3" : null),
    });
    expect(other.commentPicks).toEqual([{ feedbackId: late, variant: "v3" }]);
    expect([other.render, other.code]).toEqual(["v3", new Set(["v3"])]);
    expect(other.writesFor(late)).toEqual(["working", "done"]);
  });

  it("finds a comment pick it recorded, orders a pick made by a reply by that reply, and reads a clarification", () => {
    const world = new World();
    // A comment applied in an earlier session counts without being named again.
    const old = world.comment();
    world.agentReply(old, `${rendering("v1")}\nBefore: Variants`);
    world.agentReply(old, `${applied("v1")}\nsrc/Pricing.tsx`);
    world.status(old, "done");
    world.render = "v1";
    expect(world.picks()).toMatchObject({ applied: "v1", appliedBy: old, events: [{ feedbackId: old, source: "comment" }] });
    // An ambiguous comment waits for the user; their reply naming v3 is read, and comes after a bar pick of v2.
    const asked = world.comment();
    world.status(asked, "needs-info");
    const bar = world.pick("v2");
    const answer = world.userReply(asked);
    expect(world.picks()).toMatchObject({ action: "read", unread: [asked] });
    world.commentPicks.push({ feedbackId: asked, variant: "v3", replyId: answer });
    // Its newest reply is the user's, so the agent reviews it (it confirms v3) before applying.
    expect(world.picks()).toMatchObject({ action: "review", next: { feedbackId: asked, variant: "v3" }, fallback: [bar] });
  });

  it("refuses a rejected variant when the agent's own reply lands after a decline sent mid-apply", () => {
    const world = new World();
    const older = world.pick("v1");
    const rejected = world.pick("v2");
    // While the agent verifies v2, the user declines it, and the agent then posts a progress reply that read nothing.
    runAgent(world, {
      afterRender: (id) => {
        if (id !== rejected || world.items.get(id)!.replies.some((reply) => reply.author.kind === "user")) return;
        world.userReply(id);
        world.agentReply(id, "Running the build and the tests.");
      },
    });
    expect(world.items.get(rejected)!.status).toBe("resolved");
    expect(world.writesFor(rejected)).not.toContain("done");
    expect(world.markersOf(rejected)).not.toContain(applied("v2"));
    expect(world.picks()).toMatchObject({ applied: "v1", appliedBy: older });
    expect(world.render).toBe("v1");
  });

  it("never counts an Applied line posted after an unread decline, whoever wrote last", () => {
    const world = new World();
    const pick = world.pick("v2");
    world.agentReply(pick, `${rendering("v2")}\nBefore: Variants`);
    world.render = "v2";
    world.userReply(pick);
    world.status(pick, "done");
    world.agentReply(pick, `${applied("v2")}\nsrc/Pricing.tsx`);
    world.agentReply(pick, "Anything else?");
    expect(world.picks()).toMatchObject({ applied: null, unrecorded: [pick], events: [{ state: "closed", userReplyPending: true }] });
    // A Read line posted later never makes that earlier Applied line count, even once the pick is archived.
    world.status(pick, "archived");
    world.answer(pick, "Withdrawn.", "Noted.");
    expect(world.picks()).toMatchObject({ applied: null, cleanup: null, unrecorded: [pick] });
    world.status(pick, "done");
    // Once a reply reads it, an Applied line after that counts again.
    world.answer(pick, "Thanks.", "Noted.");
    world.agentReply(pick, `${applied("v2")}\nsrc/Pricing.tsx`);
    expect(world.picks()).toMatchObject({ applied: "v2", appliedBy: pick, events: [{ userReplyPending: false }] });
  });

  it("puts back a second render edit for a pick whose first one was put back, when it is withdrawn", () => {
    const world = new World();
    const pick = world.pick("v2");
    world.agentReply(pick, `${rendering("v2")}\nBefore: Variants`);
    world.agentReply(pick, `${putBack("v2")}\nI put the render back.`);
    expect(world.picks().unrecorded).toEqual([]);
    runAgent(world, { afterRender: (id) => world.status(id, "archived") });
    expect(world.markersOf(pick)).toEqual([rendering("v2"), putBack("v2"), rendering("v2"), putBack("v2")]);
    expect(world.render).toBe("Variants");
  });

  it("keeps a comment pick waiting for the user in front of an older pick after a restart, from its Asking line", () => {
    const world = new World();
    const older = world.pick("v1");
    const comment = world.comment();
    world.status(comment, "needs-info");
    world.agentReply(comment, `${asking("v2")}\nIts code is no longer there: which variant do you mean?`);
    // A new session, with no commentPicks: the Asking line names the pick, so the older pick is not applied.
    expect(world.picks()).toMatchObject({ action: "clarify", next: { feedbackId: comment, source: "comment" }, fallback: [older] });
  });

  it("collapses the slot without deleting any variant until the user says yes to the clean-up", () => {
    const world = new World();
    const only = world.pick("v2");
    // No answer yet: the slot renders v2 directly (so iterbar check passes), and every variant's code stays.
    runAgent(world, { cleanupAnswer: () => null });
    expect(world.picks()).toMatchObject({ applied: "v2", appliedBy: only, cleanup: "await", action: "none" });
    expect([world.render, world.code]).toEqual(["v2", new Set(["v1", "v2", "v3"])]);
    expect(world.markersOf(only).at(-1)).toBe(CLEANUP_QUESTION);
    // A reply that is not a yes keeps the code, and the agent waits again.
    world.userReply(only, "not yet");
    runAgent(world);
    expect([world.picks().cleanup, world.code]).toEqual(["await", new Set(["v1", "v2", "v3"])]);
    world.userReply(only, "yes");
    runAgent(world);
    expect([world.picks().cleanup, world.code]).toEqual([null, new Set(["v2"])]);
  });

  it("deletes nothing while a closed comment on the page has an unanswered user reply, which may pick another variant", () => {
    const world = new World();
    const closed = world.comment();
    world.status(closed, "resolved");
    world.readComments.push(closed);
    world.pick("v2");
    let reply = "";
    runAgent(world, {
      // Right after the clean-up question, the user replies on the resolved comment: "Keep v3 for pricing."
      cleanupAnswer: (pick) => {
        if (reply === "") reply = world.userReply(closed, "Keep v3 for pricing.");
        return pick === closed || reply !== "" ? "yes" : null;
      },
      classify: (id) => (id === closed ? "v3" : null),
      // The reply that made it a pick is read under review, and confirms it.
      review: () => "confirm",
    });
    expect(world.commentPicks).toEqual([{ feedbackId: closed, variant: "v3", replyId: reply }]);
    // The reply is the newest pick: v3 is applied, and only then are the other variants cleaned up.
    expect(world.picks()).toMatchObject({ applied: "v3", appliedBy: closed });
    expect([world.render, world.code]).toEqual(["v3", new Set(["v3"])]);
  });

  it("leaves a comment recorded for another slot to that slot, so two slots never wait on each other", () => {
    const world = new World();
    world.pick("v2");
    const hero = world.comment();
    world.status(hero, "needs-info");
    world.agentReply(hero, `${markerLine("asking", "h1", "hero")}\nWhich one?`);
    world.userReply(hero, "The first.");
    expect(world.picks()).toMatchObject({ action: "apply", unread: [] });
    expect(reconcileSlot([...world.items.values()], "hero", [PAGE])).toMatchObject({ action: "review", next: { feedbackId: hero } });
  });

  it("deletes nothing once the user takes back their yes to the clean-up before the deletion", () => {
    const world = new World();
    const only = world.pick("v2");
    let yes = "";
    runAgent(world, {
      beforeDelete: (id) => { if (yes === "") yes = world.userReply(id, "Wait, keep v3."); },
    });
    expect(world.code).toEqual(new Set(["v1", "v2", "v3"]));
    expect(world.picks()).toMatchObject({ applied: "v2", appliedBy: only, cleanup: "await", cleanupReply: null });
    expect(world.markersOf(only).at(-1)).toBe("Keeping them.");
  });

  it("keeps a new pick's code when it arrives between the clean-up yes and the deletion", () => {
    const world = new World();
    const first = world.pick("v2");
    let later = "";
    runAgent(world, {
      beforeDelete: () => { if (later === "") later = world.pick("v3"); },
      cleanupAnswer: (id) => (id === first ? "yes" : null),
    });
    expect(world.code).toEqual(new Set(["v1", "v2", "v3"]));
    expect(world.picks()).toMatchObject({ applied: "v3", appliedBy: later, cleanup: "await" });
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
