import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { iterationEventSchema, type IterationEvent, type Thread, type TurnState } from "@devroll/iteration";
import { createAgentSession, probeAgent, type AgentKind } from "@devroll/harness";
import { claudeCode } from "@devroll/harness/claude-code";
import { codex } from "@devroll/harness/codex";
import { createFakeAgentCli, type FakeAgentCli, type FakeAgentStep } from "@devroll/harness/testing";
import { feedbackEvents, feedbackSchema, webSocketProtocols, type DaemonEvent, type Feedback, type FeedbackStatus } from "@iterbar/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { IterbarStoreError, openFeedbackStore } from "../store/index.js";
import { commentDraft, temporaryProject } from "../store/test-support/helpers.js";
import {
  AGENT_EVENTS_PATH, AGENT_PREFIX, AGENT_TURNS_FILE, agentSystemPrompt, builtInAgentName, createFeedbackBridge, createTurnRecords,
  linkedFeedbackId, MCP_SERVER_NAME, mcpServerCommand, ownToolAllowed, type TrackedTurn, type TurnRecords,
} from "./agent.js";
import { startDaemon, startDaemonWithAgent, type RunningDaemon } from "./daemon.js";
import { KeyedSerializer } from "./routes.js";
import { bearer, connectEvents, json, multipart, send, type EventClient } from "./test-support/client.js";

const anchor = (feedbackId: string | null): Thread["anchor"] => ({
  pageUrl: "http://localhost:5173/", target: null, activeVariants: {}, viewportWidth: null, surface: feedbackId === null ? null : { feedbackId },
});

describe("what the built-in agent is given", () => {
  it("runs Iterbar's own tools without asking, the reading ones only in a read-only thread, and never waits for feedback", () => {
    expect(ownToolAllowed("mcp__iterbar__set_status", "edit")).toBe(true);
    expect(ownToolAllowed("mcp__iterbar__run_control", "edit")).toBe(true);
    expect(ownToolAllowed("mcp__iterbar__get_feedback", "read-only")).toBe(true);
    expect(ownToolAllowed("mcp__iterbar__list_slots", "read-only")).toBe(true);
    expect(ownToolAllowed("mcp__iterbar__set_status", "read-only")).toBe(false);
    expect(ownToolAllowed("mcp__iterbar__reply", "read-only")).toBe(false);
    expect(ownToolAllowed("mcp__iterbar__wait_for_feedback", "edit")).toBe(false);
    expect(ownToolAllowed("mcp__other__get_feedback", "edit")).toBe(false);
    expect(ownToolAllowed("Bash", "edit")).toBe(false);
  });

  it("starts the MCP server with this command line on the project", () => {
    expect(mcpServerCommand("/pkg/dist/cli.js", "/work/shop")).toEqual({ command: process.execPath, args: ["/pkg/dist/cli.js", "mcp", "--root", "/work/shop"] });
    expect(MCP_SERVER_NAME).toBe("iterbar");
  });

  it("names the feedback item of a thread started from one, and nothing that loosens permissions", () => {
    const linked = agentSystemPrompt({ anchor: anchor("fb_0123456789") });
    expect(linked).toContain("feedback item fb_0123456789");
    expect(linked).toContain("do not call the reply tool");
    expect(linked).toContain('expectedStatus "working"');
    expect(linked).toContain('"done" when finished or "needs-info"');
    expect(agentSystemPrompt({ anchor: null })).not.toContain("feedback item");
    expect(agentSystemPrompt()).toContain("<Variants slot=");
    expect(linked).not.toMatch(/dangerously|bypass/i);
  });

  it("reads the feedback id only from a safe id in the thread's anchor", () => {
    expect(linkedFeedbackId({ anchor: anchor("fb_0123456789") })).toBe("fb_0123456789");
    expect(linkedFeedbackId({ anchor: anchor(null) })).toBeNull();
    expect(linkedFeedbackId({ anchor: null })).toBeNull();
    expect(linkedFeedbackId({ anchor: { ...anchor(null)!, surface: { feedbackId: "../escape" } } })).toBeNull();
    expect(linkedFeedbackId({ anchor: { ...anchor(null)!, surface: { feedbackId: 7 } } })).toBeNull();
  });
});

/** Turn records kept in memory, with what is in them now. */
function memoryRecords(initial: Readonly<Record<string, TrackedTurn>> = {}): TurnRecords & { now(): Record<string, TrackedTurn> } {
  const turns = new Map(Object.entries(initial));
  return {
    all: async () => new Map(turns),
    remember: async (turnId, turn) => void turns.set(turnId, turn),
    forget: async (turnIds) => turnIds.forEach((turnId) => turns.delete(turnId)),
    now: () => Object.fromEntries(turns),
  };
}

/** A feedback store of one item, and the thread and events the bridge is given. */
function bridgeFixture(status: FeedbackStatus = "open", records?: TurnRecords) {
  let item = { id: "fb_0123456789", status, replies: [] as { author: unknown; text: string }[] } as unknown as Feedback;
  const published: DaemonEvent[] = [];
  const errors: unknown[] = [];
  const thread = {
    id: "thread-1", anchor: anchor(item.id), agent: { agent: "codex", homeId: null, model: null, permission: "edit" },
    messages: [
      { id: "m-user-1", author: { kind: "user", name: null }, text: "Bigger please", turnId: null },
      { id: "m-agent-1", author: { kind: "agent", name: null }, text: "Looking.", turnId: "turn-1" },
      { id: "m-agent-2", author: { kind: "agent", name: null }, text: "The heading is larger now.", turnId: "turn-1" },
    ],
  } as unknown as Thread;
  let deleted = false;
  const get = () => (deleted ? Promise.reject(new IterbarStoreError("not_found", "gone")) : Promise.resolve(item));
  const bridge = createFeedbackBridge({
    feedback: {
      get,
      async reply(_id, input) {
        item = { ...(await get()), replies: [...item.replies, { ...input, id: `r${item.replies.length}`, createdAt: "2026-03-01T10:00:00.000Z" }] } as Feedback;
        return item;
      },
      async setStatus(_id, next) {
        item = { ...(await get()), status: next };
        return item;
      },
      async setBarAgent(_id, on) {
        const rest: Record<string, unknown> = { ...(await get()) };
        delete rest.barAgent;
        item = (on ? { ...rest, barAgent: { since: "2026-03-01T10:00:00.000Z" } } : rest) as Feedback;
        return item;
      },
    },
    threads: { get: (threadId) => Promise.resolve(threadId === thread.id ? thread : { ...thread, id: threadId, anchor: null }) },
    statusChanges: new KeyedSerializer(),
    publish: (event) => published.push(event),
    onError: (error) => errors.push(error),
    ...(records ? { records } : {}),
  });
  const turn = (state: TurnState["status"], threadId = thread.id): IterationEvent => ({
    type: "turn.updated",
    turn: { threadId, turnId: `turn-${threadId === thread.id ? 1 : 2}`, status: state, draftText: "", tools: [], approval: null, startedAt: "2026-03-01T10:00:00.000Z" },
  });
  return {
    bridge, published, errors, turn, thread,
    item: () => item,
    set: (next: FeedbackStatus, expected?: FeedbackStatus) => {
      if (expected && item.status !== expected) throw new IterbarStoreError("status_changed", "Item changed");
      item = { ...item, status: next };
    },
    remove: () => { deleted = true; },
  };
}

describe("keeping a feedback item in step with the built-in agent", () => {
  it.each(["done", "needs-info"] as const)("accepts %s from working on the first call and restores the earlier status on undo", async (next) => {
    const original = next === "done" ? "needs-info" : "open";
    const { bridge, turn, thread, set, item, errors } = bridgeFixture(original);
    bridge.observe(turn("running"));
    const before = await bridge.beforeSend("turn-1");
    expect(before).toBe(original);
    set(next, "working");
    bridge.observe(turn("completed"));
    await bridge.settled();
    expect(item().status).toBe(next);
    await bridge.onTurnUndone(thread, before!, { skipped: [] });
    expect(item().status).toBe(original);
    expect(item().replies.map(({ text }) => text)).toEqual(["The heading is larger now.", "Turn undone."]);
    expect(errors).toEqual([]);
  });

  it("orders an immediate undo after the mirrored answer and respects a later archive", async () => {
    const { bridge, turn, thread, item, set } = bridgeFixture("needs-info");
    bridge.observe(turn("running"));
    const before = await bridge.beforeSend("turn-1");
    set("done", "working");
    bridge.observe(turn("completed"));
    set("archived");
    await bridge.onTurnUndone(thread, before!, { skipped: [] });
    expect(item().status).toBe("archived");
    expect(item().replies.at(-1)?.text).toBe("Turn undone.");
  });

  it("marks the item working while a turn runs, then adds the answer as an agent reply and waits for the user", async () => {
    const { bridge, published, errors, turn, item } = bridgeFixture();
    bridge.observe(turn("running"));
    bridge.observe(turn("awaiting-approval"));
    await bridge.settled();
    expect(item().status).toBe("working");
    // The hand-over, then the status.
    expect(published).toHaveLength(2);

    bridge.observe(turn("completed"));
    await bridge.settled();
    expect(item().status).toBe("needs-info");
    expect(item().replies).toMatchObject([{ author: { kind: "agent", name: "Codex in the bar" }, text: "The heading is larger now." }]);
    expect(published.map((event) => event.type)).toEqual(["feedback.updated", "feedback.updated", "feedback.updated", "feedback.updated"]);
    expect(errors).toEqual([]);
  });

  it("hands the item to the bar's agent before the first turn makes it working", async () => {
    const { bridge, published, turn, item } = bridgeFixture();
    bridge.observe(turn("running"));
    await bridge.settled();
    expect(item()).toMatchObject({ status: "working", barAgent: { since: expect.any(String) as string } });
    // Handed over first: no agent that waits on the feedback ever sees it working and not handed over.
    expect(published.map((event) => (event.type === "feedback.updated" ? [event.feedback.status, event.feedback.barAgent !== undefined] : null)))
      .toEqual([["open", true], ["working", true]]);
  });

  it("leaves a status the agent or the user set during the turn", async () => {
    const { bridge, turn, item, set } = bridgeFixture();
    bridge.observe(turn("running"));
    await bridge.settled();
    set("done");
    bridge.observe(turn("completed"));
    await bridge.settled();
    expect(item().status).toBe("done");
    expect(item().replies).toHaveLength(1);
  });

  it("gives the item its earlier status back when the turn fails or is stopped, with no reply", async () => {
    for (const end of ["failed", "cancelled"] as const) {
      const { bridge, turn, item } = bridgeFixture("needs-info");
      bridge.observe(turn("running"));
      bridge.observe(turn(end));
      await bridge.settled();
      expect(item().status).toBe("needs-info");
      expect(item().replies).toEqual([]);
    }
  });

  it("never reopens an archived item, and ignores turns of a general chat", async () => {
    const archived = bridgeFixture("archived");
    archived.bridge.observe(archived.turn("running"));
    archived.bridge.observe(archived.turn("failed"));
    await archived.bridge.settled();
    expect(archived.item().status).toBe("archived");

    const chat = bridgeFixture();
    chat.bridge.observe(chat.turn("running", "thread-chat"));
    chat.bridge.observe(chat.turn("completed", "thread-chat"));
    await chat.bridge.settled();
    expect(chat.item()).toMatchObject({ status: "open", replies: [] });
    expect(chat.published).toEqual([]);
  });

  it("lets a turn go on when its item was deleted", async () => {
    const { bridge, turn, errors, remove } = bridgeFixture();
    bridge.observe(turn("running"));
    await bridge.settled();
    remove();
    bridge.observe(turn("completed"));
    await bridge.settled();
    expect(errors).toEqual([]);
  });

  it("remembers the item's earlier status while a turn runs, and forgets it when the turn ends", async () => {
    for (const end of ["completed", "failed", "cancelled"] as const) {
      const records = memoryRecords();
      const { bridge, turn, errors } = bridgeFixture("needs-info", records);
      bridge.observe(turn("running"));
      await bridge.settled();
      expect(records.now()).toEqual({ "turn-1": { feedbackId: "fb_0123456789", before: "needs-info" } });
      bridge.observe(turn("awaiting-approval"));
      await bridge.settled();
      expect(Object.keys(records.now())).toEqual(["turn-1"]);
      bridge.observe(turn(end));
      await bridge.settled();
      expect(records.now()).toEqual({});
      expect(errors).toEqual([]);
    }
    // A general chat has no item, so nothing is remembered for its turns.
    const records = memoryRecords();
    const chat = bridgeFixture("open", records);
    chat.bridge.observe(chat.turn("running", "thread-chat"));
    await chat.bridge.settled();
    expect(records.now()).toEqual({});
  });

  it("gives an item its earlier status back for a turn the last daemon did not see the end of", async () => {
    const cut = { threadId: "thread-1", turnId: "turn-cut" };
    const records = memoryRecords({ "turn-cut": { feedbackId: "fb_0123456789", before: "needs-info" } });
    const { bridge, published, errors, item } = bridgeFixture("working", records);
    await bridge.restore([cut]);
    expect(item().status).toBe("needs-info");
    expect(published.map((event) => event.type)).toEqual(["feedback.updated"]);
    expect(records.now()).toEqual({});
    // Once: a second look finds nothing to give back.
    await bridge.restore([cut]);
    expect(published).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("gives the status back for a remembered turn that ended unseen, and leaves an item that was changed since or deleted", async () => {
    // The turn's end was recorded in its thread, so the service does not call it interrupted; this daemon never saw it.
    const unseen = memoryRecords({ "turn-unseen": { feedbackId: "fb_0123456789", before: "open" } });
    const ended = bridgeFixture("working", unseen);
    await ended.bridge.restore([]);
    expect(ended.item().status).toBe("open");
    expect(unseen.now()).toEqual({});

    const changedRecords = memoryRecords({ "turn-cut": { feedbackId: "fb_0123456789", before: "open" } });
    const changed = bridgeFixture("done", changedRecords);
    await changed.bridge.restore([{ threadId: "thread-1", turnId: "turn-cut" }]);
    expect(changed.item().status).toBe("done");
    expect(changed.published).toEqual([]);
    expect(changedRecords.now()).toEqual({});

    const goneRecords = memoryRecords({ "turn-cut": { feedbackId: "fb_0123456789", before: "open" } });
    const gone = bridgeFixture("working", goneRecords);
    gone.remove();
    await gone.bridge.restore([{ threadId: "thread-1", turnId: "turn-cut" }]);
    expect(gone.errors).toEqual([]);
    expect(goneRecords.now()).toEqual({});
  });

  it("leaves the item of a turn that runs in this daemon as it is", async () => {
    const records = memoryRecords();
    const { bridge, turn, item } = bridgeFixture("open", records);
    bridge.observe(turn("running"));
    await bridge.restore([]);
    expect(item().status).toBe("working");
    expect(Object.keys(records.now())).toEqual(["turn-1"]);
  });

  it("keeps the remembered turns in a file that a later daemon reads", async () => {
    const { root, cleanup } = await temporaryProject();
    try {
      const directory = join(root, ".iterbar");
      await mkdir(join(directory, "tmp"), { recursive: true });
      const file = join(directory, AGENT_TURNS_FILE);
      const records = createTurnRecords(file, join(directory, "tmp"));
      expect([...await records.all()]).toEqual([]);
      await Promise.all([
        records.remember("turn-1", { feedbackId: "fb_0123456789", before: "open" }),
        records.remember("turn-2", { feedbackId: "fb_9876543210", before: "needs-info" }),
      ]);
      // Another daemon's view of the same file.
      const later = createTurnRecords(file, join(directory, "tmp"));
      expect(Object.fromEntries(await later.all())).toEqual({
        "turn-1": { feedbackId: "fb_0123456789", before: "open" }, "turn-2": { feedbackId: "fb_9876543210", before: "needs-info" },
      });
      await later.forget(["turn-1", "turn-missing"]);
      expect([...(await records.all()).keys()]).toEqual(["turn-2"]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ schemaVersion: 1, turns: { "turn-2": { feedbackId: "fb_9876543210", before: "needs-info" } } });

      // What is not a record is left out, and a file that is not JSON counts as empty.
      await writeFile(file, JSON.stringify({ turns: { "turn-2": { feedbackId: "../escape", before: "open" }, "turn-3": { feedbackId: "fb_0123456789", before: "closed" }, "turn-4": { feedbackId: "fb_0123456789", before: "done" } } }));
      expect(Object.fromEntries(await records.all())).toEqual({ "turn-4": { feedbackId: "fb_0123456789", before: "done" } });
      await writeFile(file, "{ not json");
      expect([...await records.all()]).toEqual([]);
      await records.remember("turn-5", { feedbackId: "fb_0123456789", before: "open" });
      expect([...(await later.all()).keys()]).toEqual(["turn-5"]);
    } finally {
      await cleanup();
    }
  });

  it("names the agent that answered", () => {
    expect(builtInAgentName("claude-code")).toBe("Claude Code in the bar");
    expect(builtInAgentName(undefined)).toBe("Agent in the bar");
    // An agent that is not built in is known by the name its adapter gives.
    expect(builtInAgentName("line-agent", "Line Agent")).toBe("Line Agent in the bar");
    expect(builtInAgentName("line-agent", null)).toBe("Agent in the bar");
  });
});

describe("the daemon with its built-in agent", () => {
  let root: string;
  let cleanup: () => Promise<void>;
  const running: RunningDaemon[] = [];
  const clients: EventClient[] = [];
  const sockets: WebSocket[] = [];
  const fakes: FakeAgentCli[] = [];
  const unexpected: unknown[] = [];

  beforeEach(async () => {
    ({ root, cleanup } = await temporaryProject());
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const socket of sockets.splice(0)) socket.terminate();
    await Promise.all(running.splice(0).map((daemon) => daemon.close()));
    for (const fake of fakes.splice(0)) fake.cleanup();
    await cleanup();
    expect(unexpected.splice(0)).toEqual([]);
  });

  /** A daemon whose Claude Code is a scripted stand-in: no network, no sign-in, no model. */
  async function start(turns: readonly (readonly FakeAgentStep[])[]): Promise<{ daemon: RunningDaemon; fake: FakeAgentCli }> {
    const fake = createFakeAgentCli({ kind: "claude-code", script: { turns } });
    fakes.push(fake);
    const daemon = await startDaemonWithAgent({ projectRoot: root, onError: (error) => unexpected.push(error) }, {
      adapters: { "claude-code": claudeCode, codex },
      cliFile: join(root, "no-cli.js"),
      iteration: {
        homesFile: join(root, ".config", "agents.json"),
        harness: {
          createAgentSession: (options) => createAgentSession({ ...options, executable: fake.executable }),
          probeAgent: (options) => probeAgent({ ...options, executable: fake.executable }),
        },
      },
    });
    running.push(daemon);
    return { daemon, fake };
  }

  const call = (daemon: RunningDaemon, path: string, init: RequestInit = {}) =>
    fetch(`${daemon.url}${path}`, { ...init, headers: { ...bearer(daemon.info.token), ...init.headers } });

  async function createFeedback(daemon: RunningDaemon): Promise<Feedback> {
    const form = await multipart({ feedback: { ...commentDraft, evidenceWindow: null, text: "Make the heading bigger" } });
    const created = await send(daemon.info, { method: "POST", path: "/feedback", headers: { ...bearer(daemon.info.token), ...form.headers }, body: form.body });
    expect(created.status).toBe(201);
    return feedbackSchema.parse(JSON.parse(created.text));
  }

  async function ask(daemon: RunningDaemon, feedbackId: string | null, text: string): Promise<string> {
    const created = await call(daemon, `${AGENT_PREFIX}/threads`, {
      method: "POST", headers: json,
      body: JSON.stringify({ kind: feedbackId === null ? "chat" : "comment", anchor: anchor(feedbackId), agent: { agent: "claude-code", homeId: null, model: null, permission: "edit" } }),
    });
    expect(created.status).toBe(201);
    const { thread } = await created.json() as { thread: Thread };
    const form = new FormData();
    form.append("message", new Blob([JSON.stringify({ text, author: { kind: "user", name: null }, runAgent: true, clientMessageId: "m0123456789abcdef" })], { type: "application/json" }));
    const posted = await call(daemon, `${AGENT_PREFIX}/threads/${thread.id}/messages`, { method: "POST", body: form });
    expect([200, 201]).toContain(posted.status);
    return thread.id;
  }

  async function feedback(daemon: RunningDaemon, feedbackId: string): Promise<Feedback> {
    return feedbackSchema.parse(await (await call(daemon, `/feedback/${feedbackId}`)).json());
  }

  it("answers a feedback thread with the local agent, in that thread, without making an event for a waiting agent", async () => {
    const { daemon, fake } = await start([[{ text: "The heading is larger now." }]]);
    const item = await createFeedback(daemon);
    const seen: IterationEvent[] = [];
    const stream = new WebSocket(`ws://127.0.0.1:${daemon.info.port}${AGENT_EVENTS_PATH}`, webSocketProtocols(daemon.info.token));
    sockets.push(stream);
    stream.on("message", (data) => seen.push(iterationEventSchema.parse(JSON.parse(String(data)))));
    await new Promise<void>((resolve, reject) => {
      stream.once("open", () => resolve());
      stream.once("error", reject);
    });

    await ask(daemon, item.id, "Make it 40px");
    await expect.poll(async () => (await feedback(daemon, item.id)).status, { timeout: 15_000 }).toBe("needs-info");
    const answered = await feedback(daemon, item.id);
    expect(answered.replies).toMatchObject([{ author: { kind: "agent", name: "Claude Code in the bar" }, text: "The heading is larger now." }]);
    // What the user wrote to the built-in agent is no feedback reply: the item's only event is its creation.
    expect(feedbackEvents(answered).map((event) => event.kind)).toEqual(["created"]);

    // The probes come first (version, sign-in); the session is the start that carries the system prompt.
    const args = fake.invocations().find(({ argv }) => argv.some((arg) => arg.includes("--append-system-prompt")))?.argv ?? [];
    const argv = args.join(" ");
    const mcpConfig = args.indexOf("--mcp-config");
    expect(argv).toContain(`feedback item ${item.id}`);
    expect(mcpConfig).toBeGreaterThanOrEqual(0);
    expect(await readFile(args[mcpConfig + 1] ?? "", "utf8")).toContain(JSON.stringify(["mcp", "--root", root]).slice(1, -1));
    expect(argv).not.toContain(JSON.stringify(["mcp", "--root", root]).slice(1, -1));
    expect(argv).not.toMatch(/dangerously|bypassPermissions/);
    expect(JSON.stringify(fake.inputs())).toContain("Make it 40px");
    // The bar follows the turn on the agent's own stream.
    expect(seen.filter((event) => event.type === "turn.updated").map((event) => event.turn.status)).toContain("completed");
  }, 30_000);

  /** The example adapter `@devroll/harness` ships, as a file: what a user's adapters file would name. */
  function exampleAdapterFile(): string {
    const folders = createRequire(import.meta.url).resolve.paths("@devroll/harness") ?? [];
    const found = folders.map((folder) => join(folder, "@devroll", "harness")).find((folder) => existsSync(join(folder, "package.json")));
    if (!found) throw new Error("@devroll/harness is not installed");
    return join(realpathSync(found), "dist", "example-adapter.js");
  }

  it("runs an agent that is not built in, loaded from the user's adapters file: a home, a turn, the answer", async () => {
    // "Line Agent" is the worked example of an adapter; its CLI is a scripted stand-in like the others.
    const kind: string = "line-agent";
    const fake = createFakeAgentCli({ kind: kind as AgentKind, script: { turns: [[{ text: "The footer is tidy now." }]] } });
    fakes.push(fake);
    const config = join(root, ".config");
    await mkdir(config, { recursive: true });
    const adaptersFile = join(config, "adapters.json");
    await writeFile(adaptersFile, JSON.stringify({ adapters: [exampleAdapterFile()] }));
    const daemon = await startDaemonWithAgent({ projectRoot: root, onError: (error) => unexpected.push(error) }, {
      adapters: { "claude-code": claudeCode, codex },
      adaptersFile,
      cliFile: join(root, "no-cli.js"),
      iteration: {
        homesFile: join(config, "agents.json"),
        harness: {
          createAgentSession: (options) => createAgentSession({ ...options, executable: fake.executable }),
          // Only the example's CLI is on this machine, as far as the test goes.
          probeAgent: (options) => (options.adapter.kind === kind ? probeAgent({ ...options, executable: fake.executable }) : probeAgent({ ...options, executable: join(root, "no-such-cli") })),
        },
      },
    });
    running.push(daemon);

    const listed = await (await call(daemon, `${AGENT_PREFIX}/agent-homes`)).json() as { homes: Array<Record<string, unknown>>; agents: Array<Record<string, unknown>> };
    expect(listed.agents.map(({ kind: served, displayName }) => [served, displayName])).toEqual([["claude-code", "Claude Code"], ["codex", "Codex"], ["line-agent", "Line Agent"]]);
    expect(listed.agents[2]).toMatchObject({ home: { variable: "LINEAGENT_HOME" }, mcp: "session", commands: { signIn: "lineagent login" } });
    expect(listed.homes.find((home) => home.id === "default-line-agent")).toMatchObject({ label: "Line Agent default", installed: true, meetsVersionFloor: true });

    const home = join(root, ".config", "line-home");
    await mkdir(home);
    const added = await call(daemon, `${AGENT_PREFIX}/agent-homes`, { method: "POST", headers: json, body: JSON.stringify({ agent: kind, label: "Work", directory: home }) });
    expect(added.status).toBe(201);
    const { home: work } = await added.json() as { home: { id: string; installed: boolean } };
    expect(work.installed).toBe(true);

    const item = await createFeedback(daemon);
    const created = await call(daemon, `${AGENT_PREFIX}/threads`, {
      method: "POST", headers: json,
      body: JSON.stringify({ kind: "comment", anchor: anchor(item.id), agent: { agent: kind, homeId: work.id, model: null, permission: "edit" } }),
    });
    expect(created.status).toBe(201);
    const { thread } = await created.json() as { thread: Thread };
    const form = new FormData();
    form.append("message", new Blob([JSON.stringify({ text: "Tidy the footer", author: { kind: "user", name: null }, runAgent: true, clientMessageId: "m0123456789abcdef" })], { type: "application/json" }));
    expect((await call(daemon, `${AGENT_PREFIX}/threads/${thread.id}/messages`, { method: "POST", body: form })).status).toBe(201);

    await expect.poll(async () => (await feedback(daemon, item.id)).status, { timeout: 15_000 }).toBe("needs-info");
    expect((await feedback(daemon, item.id)).replies).toMatchObject([{ author: { kind: "agent", name: "Line Agent in the bar" }, text: "The footer is tidy now." }]);
    const { thread: answered } = await (await call(daemon, `${AGENT_PREFIX}/threads/${thread.id}`)).json() as { thread: Thread };
    expect(answered.messages.map(({ author, text }) => [author.kind, text])).toEqual([["user", "Tidy the footer"], ["agent", "The footer is tidy now."]]);
    // The session ran in the added home, and was never asked to skip its permission checks.
    const started = fake.invocations().find((invocation) => invocation.env.LINEAGENT_HOME === home);
    expect(started).toBeDefined();
    expect(fake.invocations().map(({ argv }) => argv.join(" ")).join("\n")).not.toMatch(/dangerously|bypass|skip-permissions/i);
    expect(JSON.stringify(fake.inputs())).toContain("Tidy the footer");
  }, 30_000);

  const post = (daemon: RunningDaemon, path: string, body: Record<string, unknown>) =>
    call(daemon, path, { method: "POST", headers: json, body: JSON.stringify({ schemaVersion: 2, ...body }) });
  const errorCode = async (response: Response) => ({ status: response.status, code: ((await response.json()) as { error?: { code?: string } }).error?.code });

  it("says in its info that it runs the agent", async () => {
    const { daemon } = await start([]);
    expect(daemon.info.features).toContain("agent");
    expect((await (await call(daemon, "/info?features=1")).json() as { features?: string[] }).features).toContain("agent");
  });

  it("keeps a waiting agent off an item handed to the bar's agent, until the user takes it back", async () => {
    const { daemon } = await start([]);
    const item = await createFeedback(daemon);
    const own = await connectEvents(daemon.info);
    if (!own.accepted) throw new Error("events refused");
    clients.push(own.client);
    const events = own.client;

    const handed = feedbackSchema.parse(await (await post(daemon, `/feedback/${item.id}/bar-agent`, { on: true })).json());
    expect(handed.barAgent).toBeDefined();
    expect(Date.parse(handed.updatedAt)).toBeGreaterThan(Date.parse(item.updatedAt));
    expect(await events.next()).toMatchObject({ type: "feedback.updated", feedback: { id: item.id, barAgent: handed.barAgent } });
    // Handing it over again changes nothing.
    expect(feedbackSchema.parse(await (await post(daemon, `/feedback/${item.id}/bar-agent`, { on: true })).json())).toEqual(handed);

    // The claim of an agent that read the item while it was open is refused, and nothing changes.
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/status`, { status: "working", expectedStatus: "open" })))
      .toEqual({ status: 409, code: "status_changed" });
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/status`, { status: "working" }))).toEqual({ status: 409, code: "status_changed" });
    expect(await feedback(daemon, item.id)).toMatchObject({ status: "open", barAgent: handed.barAgent });
    // The user's own actions, and the bar's agent closing the item, go through as before.
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "archived" })).status).toBe(200);
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "open" })).status).toBe(200);
    expect((await feedback(daemon, item.id)).barAgent).toEqual(handed.barAgent);

    const back = feedbackSchema.parse(await (await post(daemon, `/feedback/${item.id}/bar-agent`, { on: false })).json());
    expect(back.barAgent).toBeUndefined();
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "working", expectedStatus: "open" })).status).toBe(200);
  });

  it("keeps an item with the bar's agent while that agent works on it", async () => {
    const { daemon } = await start([[{ tool: { name: "Bash", input: { command: "ls" }, approval: true } }, { text: "Done." }]]);
    const item = await createFeedback(daemon);
    await ask(daemon, item.id, "Make it 40px");
    await expect.poll(async () => (await feedback(daemon, item.id)).status, { timeout: 15_000 }).toBe("working");
    // Neither the user's "Ask agent" nor another agent's claim takes it away from a turn that still runs.
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/bar-agent`, { on: false }))).toEqual({ status: 409, code: "status_changed" });
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/status`, { status: "working" }))).toEqual({ status: 409, code: "status_changed" });
    expect((await feedback(daemon, item.id)).barAgent).toBeDefined();
  }, 30_000);

  it("does not hand over an item another agent already works on", async () => {
    const { daemon } = await start([]);
    const item = await createFeedback(daemon);
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "working", expectedStatus: "open" })).status).toBe(200);
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/bar-agent`, { on: true }))).toEqual({ status: 409, code: "status_changed" });
    expect(await feedback(daemon, item.id)).toMatchObject({ status: "working" });
    expect((await feedback(daemon, item.id)).barAgent).toBeUndefined();
    // Once that agent is done with it, the user can hand it over.
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "needs-info", expectedStatus: "working" })).status).toBe(200);
    expect((await post(daemon, `/feedback/${item.id}/bar-agent`, { on: true })).status).toBe(200);
    expect(await errorCode(await post(daemon, `/feedback/${item.id}/bar-agent`, { on: "yes" }))).toEqual({ status: 400, code: "invalid_request" });
    expect((await post(daemon, "/feedback/fb_missing00000/bar-agent", { on: true })).status).toBe(404);
  });

  it("keeps an item's chat through archive and reopen, and deletes it with the item", async () => {
    const { daemon } = await start([[{ text: "The heading is larger now." }], [{ text: "Still here." }]]);
    const item = await createFeedback(daemon);
    const other = await createFeedback(daemon);
    const threadId = await ask(daemon, item.id, "Make it 40px");
    const otherThreadId = await ask(daemon, other.id, "And this one");
    await expect.poll(async () => (await feedback(daemon, item.id)).status, { timeout: 15_000 }).toBe("needs-info");
    await expect.poll(async () => (await feedback(daemon, other.id)).status, { timeout: 15_000 }).toBe("needs-info");
    const threadIds = async () => ((await (await call(daemon, `${AGENT_PREFIX}/threads`)).json()) as { threads: Thread[] }).threads.map(({ id }) => id).sort();

    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "archived" })).status).toBe(200);
    expect((await post(daemon, `/feedback/${item.id}/status`, { status: "open" })).status).toBe(200);
    expect(await threadIds()).toEqual([threadId, otherThreadId].sort());
    const linked = (await (await call(daemon, `${AGENT_PREFIX}/threads/${threadId}`)).json()) as { thread: Thread };
    expect(linkedFeedbackId(linked.thread)).toBe(item.id);
    expect((await feedback(daemon, item.id)).barAgent).toBeDefined();

    expect((await call(daemon, `/feedback/${item.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await threadIds()).toEqual([otherThreadId]);
    expect((await call(daemon, `${AGENT_PREFIX}/threads/${threadId}`)).status).toBe(404);

    // Delete all takes the rest.
    expect((await call(daemon, "/feedback", { method: "DELETE" })).status).toBe(200);
    expect(await threadIds()).toEqual([]);
  }, 30_000);

  it("leaves feedback alone for a general chat", async () => {
    const { daemon } = await start([[{ text: "Done." }]]);
    const item = await createFeedback(daemon);
    const threadId = await ask(daemon, null, "Tidy the footer");
    await expect.poll(async () => {
      const { thread } = await (await call(daemon, `${AGENT_PREFIX}/threads/${threadId}`)).json() as { thread: Thread };
      return thread.messages.at(-1)?.text;
    }, { timeout: 15_000 }).toBe("Done.");
    expect(await feedback(daemon, item.id)).toMatchObject({ status: "open", replies: [] });
  }, 30_000);

  it("guards the agent's routes and events like its own: token, registered origin, Iterbar's subprotocol", async () => {
    const { daemon } = await start([]);
    expect((await fetch(`${daemon.url}${AGENT_PREFIX}/threads`)).status).toBe(401);
    const foreign = await send(daemon.info, { path: `${AGENT_PREFIX}/threads`, headers: { ...bearer(daemon.info.token), origin: "http://evil.example" } });
    expect(foreign.status).toBe(403);
    expect((await connectEvents(daemon.info, { protocols: ["iterbar.v1"] }, AGENT_EVENTS_PATH)).accepted).toBe(false);
    expect((await connectEvents(daemon.info, { headers: { origin: "http://evil.example" } }, AGENT_EVENTS_PATH)).accepted).toBe(false);
    expect((await call(daemon, `${AGENT_PREFIX}/threads`)).status).toBe(200);
    // The feedback stream stays what it was: it carries no agent event.
    const own = await connectEvents(daemon.info);
    if (!own.accepted) throw new Error("events refused");
    clients.push(own.client);
    await ask(daemon, null, "Hello");
    await expect(own.client.next(400)).rejects.toThrow("No daemon event arrived");
  }, 30_000);

  it("gives an item its earlier status back when it starts after a daemon that was cut off in the middle of a turn", async () => {
    const first = await start([]);
    const item = await createFeedback(first.daemon);
    const created = await call(first.daemon, `${AGENT_PREFIX}/threads`, {
      method: "POST", headers: json,
      body: JSON.stringify({ kind: "comment", anchor: anchor(item.id), agent: { agent: "claude-code", homeId: null, model: null, permission: "edit" } }),
    });
    const { thread } = await created.json() as { thread: Thread };
    expect((await post(first.daemon, `/feedback/${item.id}/status`, { status: "working", expectedStatus: "open" })).status).toBe(200);
    await first.daemon.close();
    running.splice(running.indexOf(first.daemon), 1);

    // What a daemon leaves that is stopped while the agent works: the thread still names its turn, the item reads
    // `working`, and the file says what the item was before.
    const turnId = "turn-cut-0001";
    const threadFile = join(root, ".iterbar", "threads", thread.id, "thread.json");
    const stored = JSON.parse(await readFile(threadFile, "utf8")) as Record<string, unknown>;
    await writeFile(threadFile, JSON.stringify({ ...stored, status: "working", activeTurnId: turnId }));
    const turnsFile = join(root, ".iterbar", AGENT_TURNS_FILE);
    await writeFile(turnsFile, JSON.stringify({ schemaVersion: 1, turns: { [turnId]: { feedbackId: item.id, before: "open" } } }));

    const { daemon } = await start([]);
    // Done before the daemon answers anything.
    expect((await feedback(daemon, item.id)).status).toBe("open");
    expect(JSON.parse(await readFile(turnsFile, "utf8"))).toEqual({ schemaVersion: 1, turns: {} });
    const after = (await (await call(daemon, `${AGENT_PREFIX}/threads/${thread.id}`)).json()) as { thread: Thread };
    expect(after.thread.status).toBe("open");
    expect(after.thread.messages.at(-1)?.text).toContain("this turn was cut short");
  });

  it("serves everything else as before when it is started without an agent", async () => {
    const daemon = await startDaemonWithAgent({ projectRoot: root, onError: (error) => unexpected.push(error) }, false);
    running.push(daemon);
    expect((await call(daemon, `${AGENT_PREFIX}/threads`)).status).toBe(404);
    // A bar reads this instead of asking for the routes above.
    expect(daemon.info.features).not.toContain("agent");
    expect((await (await call(daemon, "/info?features=1")).json() as { features?: string[] }).features).toEqual(daemon.info.features);
    expect((await call(daemon, "/feedback")).status).toBe(200);
    expect((await connectEvents(daemon.info, {}, AGENT_EVENTS_PATH)).accepted).toBe(false);
  });

  it.each(["regular file", "symbolic link"])("starts with chat off and turn records stored as a %s", async (kind) => {
    const store = await openFeedbackStore(root);
    let feedbackId: string;
    try {
      const item = await store.create({ ...commentDraft, evidenceWindow: null });
      feedbackId = item.id;
      await store.setBarAgent(feedbackId, true);
      await store.setStatus(feedbackId, "working");
    } finally {
      await store.close();
    }
    const turnsFile = join(store.paths.directory, AGENT_TURNS_FILE);
    const linked = kind === "symbolic link";
    const source = linked ? join(root, "other-turns.json") : turnsFile;
    const records = JSON.stringify({ schemaVersion: 1, turns: { "test-turn": { feedbackId, before: "needs-info" } } });
    await writeFile(source, records);
    if (linked) await symlink(source, turnsFile);

    const daemon = await startDaemon({ projectRoot: root, onError: (error) => unexpected.push(error) });
    running.push(daemon);
    const released = await feedback(daemon, feedbackId);
    expect(released.status).toBe(linked ? "open" : "needs-info");
    expect(released.barAgent).toBeUndefined();
  });
});
