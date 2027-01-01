import { afterEach, describe, expect, it } from "vitest";
import type { IterationEvent, Thread, TurnState } from "../protocol.js";
import type { Checkpoints } from "./checkpoints.js";
import { iterationError } from "./errors.js";
import type { AgentHomeRegistry } from "./homes.js";
import type { ThreadStore } from "./store.js";
import { countingIds, fakeAgent, fakeHarness } from "./test-support.js";
import { createTurnManager, type TurnManager } from "./turns.js";

const THREAD: Thread = {
  schemaVersion: 1, id: "thread-0001", kind: "chat", title: "", status: "working", anchor: null, choice: null, messages: [],
  agent: { agent: "claude-code", homeId: null, model: null, permission: "edit" }, resumeToken: null, claim: null, lastTurnId: null,
  activeTurnId: null, createdAt: "2026-03-01T10:00:00.000Z", updatedAt: "2026-03-01T10:00:00.000Z",
};

let manager: TurnManager | undefined;

afterEach(async () => {
  await manager?.close();
  manager = undefined;
});

/** A turn manager over one thread held in memory, whose writes fail while `failures` is above zero. */
function setUp() {
  const disk = { thread: THREAD, failures: 0 };
  const store: ThreadStore = {
    directory: "/fake/threads",
    list: async () => ({ threads: [disk.thread], corrupt: [] }),
    get: async (threadId) => (threadId === disk.thread.id ? disk.thread : null),
    create: async (thread) => thread,
    async update(threadId, change) {
      if (threadId !== disk.thread.id) throw iterationError("thread_not_found", "There is no such thread");
      const next = await change(disk.thread);
      if (next === disk.thread) return next;
      if (disk.failures > 0) {
        disk.failures -= 1;
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      disk.thread = next;
      return next;
    },
    delete: async () => false,
    attachmentPath: () => "/fake/attachment.png",
    writeAttachment: async () => undefined,
    readAttachment: async () => null,
  };
  // A project that is not a Git work tree: no turn has a checkpoint.
  const checkpoints: Checkpoints = {
    take: async () => false, finish: async () => false, scope: async () => null, restore: async () => null, drop: async () => undefined, list: async () => [], look: async () => null,
  };
  const agent = fakeAgent("claude-code");
  const events: IterationEvent[] = [];
  const errors: unknown[] = [];
  /** Every thread the manager announced, as the service would show it. */
  const announced: Thread[] = [];
  let clock = Date.parse("2026-03-01T10:00:00.000Z");
  manager = createTurnManager({
    projectRoot: "/fake/project",
    adapters: { "claude-code": agent.adapter },
    harness: async () => fakeHarness,
    store,
    homes: {} as AgentHomeRegistry,
    checkpoints,
    publish: (event) => events.push(structuredClone(event)),
    announce: (thread) => void announced.push(manager?.settled(thread) ?? thread),
    present: (thread) => thread,
    onError: (error) => errors.push(error),
    maxSessions: 3,
    now: () => new Date(clock++),
    idGenerator: countingIds(),
    sessionIdleMs: 60_000,
    cancelConfirmMs: 1000,
    deltaIntervalMs: 0,
    saveRetryDelaysMs: [5, 5],
    settleRetryMs: 5,
  });
  const turns = manager;
  const lastTurn = (): TurnState | undefined => events.filter((event) => event.type === "turn.updated").at(-1)?.turn;
  const begin = async () => {
    const reserved = turns.reserve(disk.thread);
    // As the service does with the message that starts the turn.
    disk.thread = { ...disk.thread, status: "working", activeTurnId: reserved.turnId };
    await turns.launch(reserved, disk.thread, { text: "Go" });
    return agent.session();
  };
  const texts = () => disk.thread.messages.map(({ text }) => text);
  return { disk, turns, events, errors, announced, begin, lastTurn, texts };
}

describe("a thread that cannot be written", () => {
  it("keeps a message it could not store in the turn's draft, and stores it with the next one", async () => {
    const { disk, turns, errors, begin, lastTurn, texts } = setUp();
    const session = await begin();
    disk.failures = 1;
    session.emit({ type: "message.completed", turnId: session.turnId, messageId: "m1", text: "First part.", final: false });
    await expect.poll(() => errors).toHaveLength(1);
    await expect.poll(() => turns.turn(disk.thread.id)?.draftText).toBe("First part.\n\n");
    expect(texts()).toEqual([]);

    session.emit({ type: "message.delta", turnId: session.turnId, messageId: "m2", text: "Second" });
    await expect.poll(() => turns.turn(disk.thread.id)?.draftText).toBe("First part.\n\nSecond");
    session.reply("Second part.");
    await expect.poll(() => turns.turns()).toEqual([]);
    expect(texts()).toEqual(["First part.", "Second part."]);
    expect(lastTurn()).toMatchObject({ status: "completed", draftText: "" });
    expect(disk.thread).toMatchObject({ status: "open", activeTurnId: null });
  });

  it("writes the end of a turn on a later try, with the answer that could not be stored before", async () => {
    const { disk, turns, errors, begin, lastTurn, texts } = setUp();
    const session = await begin();
    // The message fails, and so does the first try at the turn's end.
    disk.failures = 2;
    session.reply("The answer.");
    await expect.poll(() => turns.turns()).toEqual([]);
    expect(errors).toHaveLength(2);
    expect(texts()).toEqual(["The answer."]);
    expect(lastTurn()).toMatchObject({ status: "completed", draftText: "" });
    expect(disk.thread.status).toBe("open");
  });

  it("does not call a turn completed whose end was never written, and leaves its answer with the clients", async () => {
    const { disk, turns, errors, begin, lastTurn, texts } = setUp();
    const session = await begin();
    disk.failures = Number.POSITIVE_INFINITY;
    session.emit({ type: "message.delta", turnId: session.turnId, messageId: "m1", text: "Still writ" });
    session.reply("The answer.");
    await expect.poll(() => turns.turns()).toEqual([]);
    // Once for the message, then for each of the three tries at the end.
    expect(errors).toHaveLength(4);
    expect(texts()).toEqual([]);
    expect(lastTurn()).toMatchObject({ status: "failed", draftText: "The answer." });
  });

  it("takes a thread out of work when its turn's end was never written, and writes that once it can", async () => {
    const { disk, turns, errors, announced, begin, texts } = setUp();
    const session = await begin();
    const before = { ...disk.thread, lastTurnId: "turn-before" };
    disk.thread = before;
    disk.failures = Number.POSITIVE_INFINITY;
    session.reply("The answer.");
    await expect.poll(() => turns.turns()).toEqual([]);
    const reported = errors.length;

    // The file cannot say so, so the thread is shown as it stands: not at work, and with no turn to undo.
    expect(disk.thread).toBe(before);
    expect(before).toMatchObject({ status: "working", lastTurnId: "turn-before" });
    expect(turns.settled(before)).toMatchObject({ status: "open", activeTurnId: null, lastTurnId: null });
    expect(announced.at(-1)).toMatchObject({ id: before.id, status: "open", lastTurnId: null });
    // Another thread, and this one once it has another turn, are left as they are.
    const other = { ...before, id: "thread-0002" };
    expect(turns.settled(other)).toBe(other);
    const next = { ...before, activeTurnId: "turn-next" };
    expect(turns.settled(next)).toBe(next);

    // Tried again every little while, without reporting the same failure each time.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(disk.thread).toBe(before);
    expect(errors).toHaveLength(reported);

    disk.failures = 0;
    await expect.poll(() => disk.thread.status).toBe("open");
    expect(disk.thread).toMatchObject({ activeTurnId: null, lastTurnId: null });
    expect(texts()).toEqual([expect.stringContaining("its end could not be saved")]);
    expect(disk.thread.messages.at(-1)).toMatchObject({ author: { kind: "agent", name: null }, turnId: null });
    expect(announced.at(-1)).toBe(disk.thread);
    expect(turns.settled(disk.thread)).toBe(disk.thread);
  });

  it("leaves a thread alone that has started another turn before the end of the last one could be written", async () => {
    const { disk, turns, begin, texts } = setUp();
    const session = await begin();
    disk.failures = Number.POSITIVE_INFINITY;
    session.reply("The answer.");
    await expect.poll(() => turns.turns()).toEqual([]);
    disk.failures = 0;
    // The next message took the thread before the late write got to it.
    const taken = { ...disk.thread, activeTurnId: "turn-next" };
    disk.thread = taken;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(disk.thread).toBe(taken);
    expect(texts()).toEqual([]);
  });
});
