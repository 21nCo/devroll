// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { postMessageRequestSchema } from "../protocol.js";
import { buildMessageForm, createIterationClient, IterationRequestError, reduceIterationEvent, type IterationState } from "./client.js";
import { createFetchTransport } from "./fetch-transport.js";
import { CONTEXT, errorResponse, fakeDaemon, fakeHome, fakeMessage, fakeThread, fakeTurn, NOW } from "./test-helpers.js";

const EMPTY: IterationState = { threads: [], turns: new Map(), homes: [], defaults: null, connection: "idle" };
const PNG = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });

describe("reduceIterationEvent", () => {
  it("keeps threads sorted by updatedAt, newest first, and replaces a thread by id", () => {
    const older = fakeThread({ id: "thread-older", updatedAt: "2026-01-01T00:00:00.000Z" });
    const newer = fakeThread({ id: "thread-newer", updatedAt: "2026-01-03T00:00:00.000Z" });
    let state = reduceIterationEvent(EMPTY, { type: "thread.created", thread: older });
    state = reduceIterationEvent(state, { type: "thread.created", thread: newer });
    expect(state.threads.map(({ id }) => id)).toEqual(["thread-newer", "thread-older"]);

    state = reduceIterationEvent(state, { type: "thread.updated", thread: { ...older, title: "Renamed", updatedAt: "2026-01-04T00:00:00.000Z" } });
    expect(state.threads.map(({ id, title }) => [id, title])).toEqual([["thread-older", "Renamed"], ["thread-newer", ""]]);
  });

  it("drops a deleted thread together with its turn", () => {
    let state = reduceIterationEvent(EMPTY, { type: "thread.created", thread: fakeThread() });
    state = reduceIterationEvent(state, { type: "turn.updated", turn: fakeTurn() });
    state = reduceIterationEvent(state, { type: "thread.deleted", threadId: "thread-0001" });
    expect(state.threads).toEqual([]);
    expect(state.turns.size).toBe(0);
  });

  it("appends deltas to the running turn's draft text", () => {
    let state = reduceIterationEvent(EMPTY, { type: "turn.updated", turn: fakeTurn({ draftText: "Hel" }) });
    for (const text of ["lo", " ", "world"]) state = reduceIterationEvent(state, { type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text });
    expect(state.turns.get("thread-0001")).toEqual(fakeTurn({ draftText: "Hello world" }));
  });

  it("starts a running turn from a delta that arrives before the turn itself, and from one of a newer turn", () => {
    let state = reduceIterationEvent(EMPTY, { type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "Hi" }, () => NOW);
    expect(state.turns.get("thread-0001")).toEqual(fakeTurn({ draftText: "Hi" }));
    state = reduceIterationEvent(state, { type: "turn.delta", threadId: "thread-0001", turnId: "turn-0002", text: "Next" }, () => NOW);
    expect(state.turns.get("thread-0001")).toEqual(fakeTurn({ turnId: "turn-0002", draftText: "Next" }));
  });

  it("does not change earlier states", () => {
    const first = reduceIterationEvent(EMPTY, { type: "turn.updated", turn: fakeTurn({ draftText: "a" }) });
    reduceIterationEvent(first, { type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "b" });
    expect(first.turns.get("thread-0001")?.draftText).toBe("a");
    expect(EMPTY.turns.size).toBe(0);
  });
});

describe("createIterationClient", () => {
  it("applies daemon events, tells its subscribers, and ignores events that are not its own", () => {
    const daemon = fakeDaemon();
    const client = createIterationClient(daemon.transport);
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);

    daemon.emit({ type: "frame.changed", frameId: "frame-0001" });
    daemon.emit({ type: "thread.created", thread: { id: "not valid" } });
    daemon.emit("not an event");
    expect(listener).not.toHaveBeenCalled();

    daemon.emit({ type: "thread.created", thread: fakeThread() });
    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    daemon.emit({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "Hel" });
    daemon.emit({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "lo" });
    expect(listener).toHaveBeenCalledTimes(4);
    expect(client.getState().threads).toEqual([fakeThread()]);
    expect(client.getState().turns.get("thread-0001")?.draftText).toBe("Hello");

    unsubscribe();
    daemon.emit({ type: "thread.deleted", threadId: "thread-0001" });
    expect(listener).toHaveBeenCalledTimes(4);
    expect(client.getState().threads).toEqual([]);
  });

  it("stops applying events once disposed", () => {
    const daemon = fakeDaemon();
    const client = createIterationClient(daemon.transport);
    client.dispose();
    daemon.emit({ type: "thread.created", thread: fakeThread() });
    expect(client.getState().threads).toEqual([]);
  });

  it("loads threads, turns, homes and defaults on refresh", async () => {
    const defaults = { agent: { agent: "codex" as const, homeId: null, model: null, permission: "read-only" as const } };
    const daemon = fakeDaemon({
      threads: [fakeThread({ id: "thread-older", updatedAt: "2026-01-01T00:00:00.000Z" }), fakeThread()],
      turns: [fakeTurn()], homes: [fakeHome()], defaults,
    });
    const client = createIterationClient(daemon.transport);
    const seen: string[] = [];
    client.subscribe((state) => seen.push(state.connection));
    await client.refresh();
    const state = client.getState();
    expect(seen).toEqual(["loading", "ready"]);
    expect(state.threads.map(({ id }) => id)).toEqual(["thread-0001", "thread-older"]);
    expect(state.turns.get("thread-0001")).toEqual(fakeTurn());
    expect(state.homes).toEqual([fakeHome()]);
    expect(state.defaults).toEqual(defaults);
    expect(daemon.lines().sort()).toEqual(["GET /agent-homes", "GET /defaults", "GET /threads", "GET /turns"]);
  });

  /** A client whose homes list answers only once `answerHomes` is called, as when the daemon asks every agent's CLI first. */
  function slowHomes(daemon: ReturnType<typeof fakeDaemon>) {
    let answerHomes = (): void => undefined;
    const probing = new Promise<void>((resolve) => {
      answerHomes = resolve;
    });
    const client = createIterationClient({
      ...daemon.transport,
      async request(path, init) {
        const response = await daemon.transport.request(path, init);
        if (path.startsWith("/agent-homes")) await probing;
        return response;
      },
    });
    return { client, answerHomes };
  }
  const LATER = "2026-01-05T10:00:05.000Z";

  it("keeps a new thread's choice over an older listing and rolls back a refused change", async () => {
    const agent = { agent: "claude-code", homeId: "home-work", model: null, permission: "edit" as const };
    const daemon = fakeDaemon({}, ({ path }) => path === "/threads"
      ? { thread: fakeThread({ agent }) } : errorResponse(409, "turn_running", "Busy"));
    const { client, answerHomes } = slowHomes(daemon);
    const refresh = client.refresh();
    await client.createThread({ kind: "chat", agent });
    answerHomes();
    await refresh;
    expect(client.getState().defaults).toEqual({ agent });
    await expect(client.setAgent("thread-0001", { ...agent, homeId: null })).rejects.toMatchObject({ code: "turn_running" });
    expect(client.getState().defaults).toEqual({ agent });
  });

  it("keeps what events said while a refresh was loading, over the lists it read before them", async () => {
    const daemon = fakeDaemon({ threads: [fakeThread(), fakeThread({ id: "thread-gone" })], turns: [fakeTurn(), fakeTurn({ threadId: "thread-gone", turnId: "turn-gone" })], homes: [fakeHome()] });
    const { client, answerHomes } = slowHomes(daemon);
    const refreshing = client.refresh();
    await vi.waitFor(() => expect(daemon.lines()).toHaveLength(4));
    // The lists were read with the turn running; it ends, and the thread gets its answer, before the homes are in.
    const answered = fakeThread({ messages: [fakeMessage({ author: { kind: "agent", name: null }, turnId: "turn-0001" })], updatedAt: LATER });
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "completed" }) });
    daemon.emit({ type: "thread.updated", thread: answered });
    daemon.emit({ type: "thread.deleted", threadId: "thread-gone" });
    daemon.emit({ type: "thread.created", thread: fakeThread({ id: "thread-new", updatedAt: LATER }) });
    answerHomes();
    await refreshing;
    const state = client.getState();
    expect(state.connection).toBe("ready");
    expect(state.turns.get("thread-0001")?.status).toBe("completed");
    expect(state.threads.map(({ id }) => id).sort()).toEqual(["thread-0001", "thread-new"]);
    expect(state.threads.find(({ id }) => id === "thread-0001")).toEqual(answered);
    expect([...state.turns.keys()]).toEqual(["thread-0001"]);
    expect(state.homes).toEqual([fakeHome()]);
  });

  it("keeps the turn a message started while a refresh was loading", async () => {
    const started = fakeTurn({ turnId: "turn-0002" });
    const daemon = fakeDaemon({ threads: [fakeThread()], homes: [fakeHome()] }, () => ({ thread: fakeThread({ messages: [fakeMessage()], updatedAt: LATER }), message: fakeMessage(), turn: started }));
    const { client, answerHomes } = slowHomes(daemon);
    const refreshing = client.refresh();
    await vi.waitFor(() => expect(daemon.lines()).toHaveLength(4));
    await client.postMessage("thread-0001", { text: "Fake message", runAgent: true });
    answerHomes();
    await refreshing;
    expect(client.getState().turns.get("thread-0001")).toEqual(started);
    expect(client.getState().threads[0]?.messages).toHaveLength(1);
  });

  it("takes the lists for what no event named, and where a list is newer than the event", async () => {
    const daemon = fakeDaemon({ threads: [fakeThread({ updatedAt: LATER })], turns: [fakeTurn({ draftText: "Fake draft" })], homes: [fakeHome()] });
    const { client, answerHomes } = slowHomes(daemon);
    // Known from before the refresh, and in no list: a thread deleted and a turn ended while this client was not told.
    daemon.emit({ type: "thread.created", thread: fakeThread({ id: "thread-old" }) });
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ threadId: "thread-old", turnId: "turn-old" }) });
    const refreshing = client.refresh();
    await vi.waitFor(() => expect(daemon.lines()).toHaveLength(4));
    // An event from before the list was read arrives after it.
    daemon.emit({ type: "thread.updated", thread: fakeThread({ title: "Fake earlier title" }) });
    // A delta alone is part of a draft, so the listed turn stays the base.
    daemon.emit({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: " more" });
    answerHomes();
    await refreshing;
    const state = client.getState();
    expect(state.threads).toEqual([fakeThread({ updatedAt: LATER })]);
    expect([...state.turns.values()]).toEqual([fakeTurn({ draftText: "Fake draft" })]);
  });

  it("accepts list answers that are bare values", async () => {
    const daemon = fakeDaemon();
    daemon.transport.request = async () => new Response(JSON.stringify([fakeHome()]));
    await expect(createIterationClient(daemon.transport).listAgentHomes()).resolves.toEqual([fakeHome()]);
  });

  it("lets an earlier refresh that ends late change nothing", async () => {
    const daemon = fakeDaemon({ threads: [fakeThread()], turns: [fakeTurn()] });
    const client = createIterationClient(daemon.transport);
    const request = daemon.transport.request.bind(daemon.transport);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let hold = true;
    daemon.transport.request = async (path, init) => {
      const answer = await request(path, init);
      if (hold && path === "/agent-homes") await held;
      return answer;
    };
    const first = client.refresh();
    await vi.waitFor(() => expect(daemon.lines()).toContain("GET /agent-homes"));
    hold = false;
    daemon.data.turns = [];
    await client.refresh();
    release();
    await first;
    expect(client.getState().turns.size).toBe(0);
    expect(client.getState().connection).toBe("ready");
  });

  it("marks the connection failed when refresh fails, and rethrows", async () => {
    const daemon = fakeDaemon();
    daemon.transport.request = async () => errorResponse(401, "unauthorized", "The token is wrong.");
    const client = createIterationClient(daemon.transport);
    await expect(client.refresh()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(client.getState().connection).toBe("error");
  });

  it("throws the daemon's error with its status, code and message", async () => {
    const daemon = fakeDaemon({}, () => errorResponse(409, "turn_running", "A turn is already running in this thread."));
    const client = createIterationClient(daemon.transport);
    const error: unknown = await client.cancelTurn("thread-0001").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IterationRequestError);
    expect(error).toMatchObject({ name: "IterationRequestError", status: 409, code: "turn_running", message: "A turn is already running in this thread." });
  });

  it("throws a generic error for a failure without the error body", async () => {
    const daemon = fakeDaemon({}, () => new Response("<h1>Bad gateway</h1>", { status: 502 }));
    await expect(createIterationClient(daemon.transport).undoTurn("thread-0001")).rejects.toMatchObject({ status: 502, code: "http_error" });
  });

  it("rejects an answer that should carry a thread and does not", async () => {
    const daemon = fakeDaemon({}, () => ({ ok: true }));
    await expect(createIterationClient(daemon.transport).createThread({ kind: "chat" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("sends a message again under the same id when its answer was lost, and another message under its own", async () => {
    let lost = true;
    const daemon = fakeDaemon({}, () => {
      if (lost) throw new TypeError("connection lost");
      return { thread: fakeThread() };
    });
    const client = createIterationClient(daemon.transport);
    const idOf = async (index: number) => (JSON.parse(await (daemon.calls[index]!.form!.get("message") as Blob).text()) as { clientMessageId: string }).clientMessageId;
    await expect(client.postMessage("thread-0001", { text: "Hi", runAgent: true })).rejects.toThrow();
    await expect(client.postMessage("thread-0001", { text: "Other", runAgent: true })).rejects.toThrow();
    lost = false;
    await client.postMessage("thread-0001", { text: "Other", runAgent: true });
    await client.postMessage("thread-0001", { text: "Other", runAgent: true });
    expect(await idOf(1)).not.toBe(await idOf(0));
    expect(await idOf(2)).toBe(await idOf(1));
    expect(await idOf(3)).not.toBe(await idOf(2));
  });

  it("posts a message as multipart with a fresh client message id and the screenshots", async () => {
    const answered = fakeThread({ messages: [fakeMessage({ text: "Make it blue" })] });
    const daemon = fakeDaemon({}, () => ({ thread: answered }));
    const client = createIterationClient(daemon.transport);
    await expect(client.postMessage("thread-0001", { text: "Make it blue", context: CONTEXT, runAgent: true, screenshots: [PNG, PNG] })).resolves.toEqual(answered);
    await client.postMessage("thread-0001", { text: "Again", runAgent: false });

    expect(daemon.lines()).toEqual(["POST /threads/thread-0001/messages", "POST /threads/thread-0001/messages"]);
    const [first, second] = daemon.calls.map(({ form }) => form);
    const part = first?.get("message");
    expect(part).toBeInstanceOf(Blob);
    expect((part as Blob).type).toBe("application/json");
    const message = postMessageRequestSchema.parse(JSON.parse(await (part as Blob).text()));
    expect(message).toMatchObject({ text: "Make it blue", author: { kind: "user", name: null }, context: CONTEXT, runAgent: true });
    const screenshots = first?.getAll("screenshot") ?? [];
    expect(screenshots).toHaveLength(2);
    expect((screenshots[0] as Blob).type).toBe("image/png");

    const again = postMessageRequestSchema.parse(JSON.parse(await (second?.get("message") as Blob).text()));
    expect(again).toMatchObject({ text: "Again", context: null, runAgent: false });
    expect(again.clientMessageId).not.toBe(message.clientMessageId);
    expect(second?.getAll("screenshot")).toEqual([]);
    expect(client.getState().threads).toEqual([answered]);
  });

  it("builds a form with only the message part when there are no screenshots", () => {
    const form = buildMessageForm({ text: "Hi", author: { kind: "user", name: null }, runAgent: true, clientMessageId: "m000000000001" });
    expect([...form.keys()]).toEqual(["message"]);
  });

  it("calls each endpoint with its method, path and body", async () => {
    const agent = { agent: "claude-code" as const, homeId: "home-work", model: "fake-model", permission: "edit" as const };
    const daemon = fakeDaemon({ homes: [fakeHome()] }, ({ path }) => (path.startsWith("/threads") ? { thread: fakeThread() } : path === "/defaults" ? { defaults: { agent } } : {}));
    const client = createIterationClient(daemon.transport);
    await client.createThread({ kind: "comment", anchor: CONTEXT, agent });
    await client.getThread("thread-0001");
    await client.setStatus("thread-0001", "done");
    await client.setAgent("thread-0001", agent);
    await client.cancelTurn("thread-0001");
    await client.undoTurn("thread-0001");
    await client.respondApproval("thread-0001", "approval/1", { behavior: "deny", message: "Not this file." });
    await client.addAgentHome({ agent: "codex", label: "Work", directory: "/fake/homes/codex-work" });
    await client.updateAgentHome("home-work", { label: "Renamed" });
    await client.registerMcp("home-work");
    await client.removeAgentHome("home-work");
    await client.setDefaults({ agent });
    await client.deleteThread("thread-0001");

    expect(daemon.calls.map(({ method, path, json }) => (json === undefined ? `${method} ${path}` : `${method} ${path} ${JSON.stringify(json)}`))).toEqual([
      `POST /threads ${JSON.stringify({ kind: "comment", anchor: CONTEXT, agent })}`,
      "GET /threads/thread-0001",
      'POST /threads/thread-0001/status {"status":"done"}',
      `POST /threads/thread-0001/agent ${JSON.stringify({ agent })}`,
      "POST /threads/thread-0001/cancel",
      "POST /threads/thread-0001/undo",
      'POST /threads/thread-0001/approvals/approval%2F1 {"behavior":"deny","message":"Not this file."}',
      'POST /agent-homes {"agent":"codex","label":"Work","directory":"/fake/homes/codex-work"}',
      "GET /agent-homes",
      'POST /agent-homes/home-work {"label":"Renamed"}',
      "GET /agent-homes",
      "POST /agent-homes/home-work/register-mcp",
      "GET /agent-homes",
      "DELETE /agent-homes/home-work",
      "GET /agent-homes",
      `POST /defaults ${JSON.stringify({ agent })}`,
      "DELETE /threads/thread-0001",
    ]);
    expect(client.getState().homes).toEqual([fakeHome()]);
    expect(client.getState().threads).toEqual([]);
  });

  it("names the turn an undo is meant for, so the daemon does not undo a newer one in its place", async () => {
    const daemon = fakeDaemon({}, () => ({ thread: fakeThread() }));
    const client = createIterationClient(daemon.transport);
    await client.undoTurn("thread-0001", { turnId: "turn-0001" });
    await client.undoTurn("thread-0001");
    expect(daemon.calls).toEqual([
      { method: "POST", path: "/threads/thread-0001/undo", json: { turnId: "turn-0001" }, form: undefined },
      { method: "POST", path: "/threads/thread-0001/undo", json: undefined, form: undefined },
    ]);
  });

  it("sends what the user agreed to with an undo, and reads what the undo did", async () => {
    const thread = fakeThread({ lastTurnId: "turn-0001" });
    const answers: unknown[] = [
      { thread, restored: [], skipped: [], ambiguous: [], wholeFolder: true, undone: false, needsConfirmation: "whole-folder" },
      { thread, restored: ["a.ts"], skipped: ["b.ts"], ambiguous: ["c.ts"], wholeFolder: false, undone: false },
      // A daemon from before it said what an undo did, and one that says it in a shape this client does not know.
      { thread },
      { restored: "all", ambiguous: [7], undone: "yes", needsConfirmation: "something-new" },
    ];
    const daemon = fakeDaemon({}, () => answers.shift());
    const client = createIterationClient(daemon.transport);
    const nothing = { restored: [], skipped: [], ambiguous: [], wholeFolder: false, undone: true, needsConfirmation: null };

    expect(await client.undoTurn("thread-0001", { turnId: "turn-0001", wholeFolder: false, ambiguous: false }))
      .toEqual({ ...nothing, wholeFolder: true, undone: false, needsConfirmation: "whole-folder" });
    // The answer carries the thread, as every answer about one thread does.
    expect(client.getState().threads).toEqual([thread]);
    expect(await client.undoTurn("thread-0001", { turnId: "turn-0001", wholeFolder: true }))
      .toEqual({ ...nothing, restored: ["a.ts"], skipped: ["b.ts"], ambiguous: ["c.ts"], undone: false });
    expect(await client.undoTurn("thread-0001", { ambiguous: true })).toEqual(nothing);
    expect(await client.undoTurn("thread-0001")).toEqual(nothing);
    expect(daemon.calls.map(({ json }) => json)).toEqual([
      { turnId: "turn-0001" }, { turnId: "turn-0001", wholeFolder: true }, { ambiguous: true }, undefined,
    ]);
  });

  it("takes the turn a posted message started, unless events already brought a newer state of it", async () => {
    const daemon = fakeDaemon({}, () => ({ thread: fakeThread(), message: fakeMessage(), turn: fakeTurn() }));
    const client = createIterationClient(daemon.transport);
    await client.postMessage("thread-0001", { text: "Go", runAgent: true });
    expect(client.getState().turns.get("thread-0001")).toEqual(fakeTurn());

    daemon.emit({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "Working" });
    daemon.emit({ type: "thread.updated", thread: fakeThread({ title: "Newer", updatedAt: "2026-01-06T10:00:00.000Z" }) });
    await client.postMessage("thread-0001", { text: "Go", runAgent: true });
    expect(client.getState().turns.get("thread-0001")?.draftText).toBe("Working");
    expect(client.getState().threads[0]?.title).toBe("Newer");
  });

  it("keeps what the daemon says about its agents, and drops what is not a description", async () => {
    const described = {
      kind: "line-agent", displayName: "Line Agent", shortName: "Line", home: null, commands: { install: null, signIn: null, update: null },
      models: [], mcp: "session", sessionKeeps: { model: true, permission: true }, permissions: ["edit"], versionFloor: "1.2.0", mark: null,
    };
    const daemon = fakeDaemon({ homes: [fakeHome()], agents: [described, { kind: "Not A Kind" }, "line-agent"] });
    const client = createIterationClient(daemon.transport);
    expect(client.getState().agents).toBeUndefined();
    await client.refresh();
    expect(client.getState().agents).toEqual([described]);
    // A daemon from before descriptions sends none: the page keeps what it knows itself.
    const older = createIterationClient(fakeDaemon({ homes: [fakeHome()] }).transport);
    await older.listAgentHomes();
    expect(older.getState().agents).toEqual([]);
  });

  it("asks the daemon to probe the homes again on a refreshing list", async () => {
    const daemon = fakeDaemon({ homes: [fakeHome()] });
    await expect(createIterationClient(daemon.transport).listAgentHomes({ refresh: true })).resolves.toEqual([fakeHome()]);
    expect(daemon.lines()).toEqual(["GET /agent-homes?refresh=1"]);
  });

  it("re-reads the homes when the daemon says they changed", async () => {
    const daemon = fakeDaemon({ homes: [fakeHome()] });
    const client = createIterationClient(daemon.transport);
    daemon.emit({ type: "agent-homes.updated" });
    await vi.waitFor(() => expect(client.getState().homes).toEqual([fakeHome()]));
  });
});

describe("createFetchTransport", () => {
  const fetchSpy = () => vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () => new Response("{}"));

  it("sends the token as a Bearer header and JSON bodies as JSON", async () => {
    const fetch = fetchSpy();
    const transport = createFetchTransport({ baseUrl: "http://127.0.0.1:4310/", token: "fake-token", fetch });
    await transport.request("/threads", { method: "POST", json: { kind: "chat" } });
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4310/iteration/threads", expect.objectContaining({
      method: "POST", credentials: "omit", body: '{"kind":"chat"}',
      headers: { "Content-Type": "application/json", Authorization: "Bearer fake-token" },
    }));
  });

  it("leaves the content type of a form to fetch, and sends no token when there is none", async () => {
    const fetch = fetchSpy();
    const transport = createFetchTransport({ baseUrl: "", prefix: "/api/iteration", token: null, fetch });
    const form = new FormData();
    await transport.request("/threads/thread-0001/messages", { method: "POST", form });
    await transport.request("/threads");
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/iteration/threads/thread-0001/messages", expect.objectContaining({ method: "POST", credentials: "same-origin", headers: {}, body: form }));
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/iteration/threads", expect.objectContaining({ method: "GET", headers: {} }));
  });

  it("gives a plain attachment URL without a token, and fetches the image once with one", async () => {
    const open = createFetchTransport({ baseUrl: "http://127.0.0.1:4310", token: null });
    await expect(open.attachmentUrl("thread-0001", "att-0001")).resolves.toBe("http://127.0.0.1:4310/iteration/threads/thread-0001/attachments/att-0001");

    const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () => new Response(PNG));
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake-object-url");
    const guarded = createFetchTransport({ baseUrl: "http://127.0.0.1:4310", token: "fake-token", fetch });
    await expect(guarded.attachmentUrl("thread-0001", "att-0001")).resolves.toBe("blob:fake-object-url");
    await expect(guarded.attachmentUrl("thread-0001", "att-0001")).resolves.toBe("blob:fake-object-url");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4310/iteration/threads/thread-0001/attachments/att-0001", { headers: { Authorization: "Bearer fake-token" } });
    createObjectURL.mockRestore();
  });

  it("passes the host's events to subscribers and returns the host's unsubscribe", () => {
    const stop = vi.fn();
    const events = vi.fn(() => stop);
    const listener = vi.fn();
    const transport = createFetchTransport({ baseUrl: "", token: null, events });
    transport.subscribe(listener)();
    expect(events).toHaveBeenCalledWith(listener);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(createFetchTransport({ baseUrl: "", token: null }).subscribe(listener)).toBeTypeOf("function");
  });
});

describe("agents from outside", () => {
  const agent = { agent: "claude-code" as const, homeId: null, model: null, permission: "edit" as const };

  it("changes the recipient without the agent, and the agent without the recipient", async () => {
    const daemon = fakeDaemon({ defaults: { agent } }, ({ json }) => ({ defaults: { agent, recipient: "outside", ...(json as object) } }));
    const client = createIterationClient(daemon.transport);
    await client.refresh();
    const choosing = client.setRecipient("outside");
    expect(client.getState().defaults).toEqual({ agent, recipient: "outside" });
    await choosing;
    const codex = { ...agent, agent: "codex" };
    const picking = client.setDefaults({ agent: codex });
    expect(client.getState().defaults).toEqual({ agent: codex, recipient: "outside" });
    await picking;
    expect(daemon.calls.slice(-2).map(({ json }) => json)).toEqual([{ recipient: "outside" }, { agent: codex }]);
  });

  it("goes back to the recipient before a choice the daemon refused", async () => {
    const daemon = fakeDaemon({ defaults: { agent } }, () => errorResponse(500, "internal", "Not now"));
    const client = createIterationClient(daemon.transport);
    await client.refresh();
    await expect(client.setRecipient("outside")).rejects.toMatchObject({ code: "internal" });
    expect(client.getState().defaults).toEqual({ agent });
  });

  it("follows who listens and what another window chose, also over a refresh", async () => {
    const daemon = fakeDaemon({}, () => ({ agents: [{ name: "Codex", lastSeenAt: NOW }] }));
    const client = createIterationClient(daemon.transport);
    expect(client.getState().outsideAgents).toBeUndefined();
    await client.listOutsideAgents();
    await client.refresh();
    expect(client.getState().outsideAgents).toEqual([{ name: "Codex", lastSeenAt: NOW }]);
    daemon.emit({ type: "outside-agents.updated", agents: [] });
    daemon.emit({ type: "defaults.updated", defaults: { agent, recipient: "outside" } });
    expect(client.getState()).toMatchObject({ outsideAgents: [], defaults: { agent, recipient: "outside" } });
  });
});
