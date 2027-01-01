import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { threadSchema, type AgentChoice, type Recipient, type Thread } from "../protocol.js";
import type { ReadConfirmedResponse, WaitForMessagesResponse } from "../responses.js";
import { cleanUp, serve, startService, type TestApi, type TestService } from "./test-support.js";

afterEach(cleanUp);

const CLAUDE: AgentChoice = { agent: "claude-code", homeId: null, model: null, permission: "edit" };
type Started = TestService & { api: TestApi };

async function start(overrides: Parameters<typeof startService>[0] = {}): Promise<Started> {
  const test = await startService(overrides);
  return { ...test, api: await serve(test.service) };
}

let count = 0;
/** Posts a message and returns its id. */
async function say(api: TestApi, threadId: string, text: string, more: Record<string, unknown> = {}): Promise<string> {
  count += 1;
  const clientMessageId = `client-${String(count).padStart(6, "0")}`;
  const answer = await api.post(threadId, { text, author: { kind: "user", name: null }, runAgent: false, clientMessageId, ...more });
  expect(answer.status).toBe(201);
  return clientMessageId;
}

async function createThread(api: TestApi, agent: AgentChoice | null = null): Promise<string> {
  return threadSchema.parse((await api.call("POST", "/threads", { kind: "chat", agent })).body.thread).id;
}

const read = async (api: TestApi, threadId: string): Promise<Thread> => threadSchema.parse((await api.call("GET", `/threads/${threadId}`)).body.thread);
const wait = async (api: TestApi, agent = "agent-a", timeoutMs = 0, more: Record<string, unknown> = {}) =>
  (await api.call("POST", "/wait", { agent, timeoutMs, ...more })).body as unknown as WaitForMessagesResponse;
const confirm = async (api: TestApi, threadId: string, deliveryId: string | null, messageIds: readonly string[], agent = "agent-a") =>
  (await api.call("POST", `/threads/${threadId}/read`, { agent, deliveryId, messageIds })).body as unknown as ReadConfirmedResponse;
const idsOf = (answer: WaitForMessagesResponse) => answer.deliveries.flatMap(({ messageIds }) => messageIds);
/** Waits and confirms, as the wait tool does. */
async function receive(api: TestApi, agent = "agent-a", timeoutMs = 0): Promise<string[]> {
  const handed = await wait(api, agent, timeoutMs);
  const got: string[] = [];
  for (const { thread, messageIds } of handed.deliveries) got.push(...(await confirm(api, thread.id, handed.deliveryId, messageIds, agent)).messageIds);
  return got;
}
const setStatus = async (api: TestApi, threadId: string, status: string, author?: string) =>
  ((await api.call("POST", `/threads/${threadId}/status`, { status, ...(author ? { author } : {}) })).body.thread as Thread).status;

describe("handing messages to an agent from outside", () => {
  it("hands a message over once, also to an agent that was waiting, and notes when it was read and by whom", async () => {
    const { api, events } = await start();
    const thread = await createThread(api);
    const waiting = receive(api, "agent-a", 5000);
    const id = await say(api, thread, "Please look");
    expect(await waiting).toEqual([id]);
    const [message] = (await read(api, thread)).messages;
    expect(message).toMatchObject({ readBy: "agent-a" });
    expect(Date.parse(message?.readAt ?? "")).toBeGreaterThan(Date.parse(message?.createdAt ?? ""));
    expect(events.at(-1)).toMatchObject({ type: "thread.updated", thread: { messages: [{ readAt: message?.readAt }] } });
    expect(await receive(api)).toEqual([]);
    expect(await receive(api, "agent-b")).toEqual([]);
  });

  it("keeps a message nobody listens for, unread", async () => {
    const { api, claude } = await start();
    const thread = await createThread(api, CLAUDE);
    const id = await say(api, thread, "Anyone there?");
    expect((await read(api, thread)).messages[0]).toMatchObject({ readAt: null });
    expect(claude.sessions).toHaveLength(0);
    expect(await receive(api)).toEqual([id]);
  });

  it("hands each message to one of two agents that wait at the same moment", async () => {
    const { api } = await start();
    const threads = await Promise.all(Array.from({ length: 5 }, () => createThread(api)));
    const waiting = ["agent-a", "agent-b"].map((agent) => receive(api, agent, 1500));
    const said = await Promise.all(threads.map((thread, index) => say(api, thread, `Message ${index}`)));
    const got = [...await Promise.all(waiting), ...await Promise.all([receive(api, "agent-a"), receive(api, "agent-b")])].flat();
    expect([...got].sort()).toEqual([...said].sort());

    const one = await say(api, threads[0] as string, "One more");
    expect((await Promise.all(["agent-a", "agent-b", "agent-c"].map((agent) => receive(api, agent)))).flat()).toEqual([one]);
  });

  it("gives a message out again when the connection broke before the answer was out", async () => {
    const { api } = await start({ deliveryConfirmMs: 60_000 });
    const thread = await createThread(api);
    const abort = new AbortController();
    const broken = api.raw("/wait", {
      method: "POST", body: JSON.stringify({ agent: "agent-a", timeoutMs: 5000 }), headers: { "content-type": "application/json" }, signal: abort.signal,
    }).catch(() => null);
    await expect.poll(async () => (await api.call("GET", "/outside-agents")).body.agents).toHaveLength(1);
    abort.abort();
    await broken;
    const id = await say(api, thread, "Please look");
    expect(await receive(api, "agent-b", 2000)).toEqual([id]);
  });

  it("gives a message out again when it was not confirmed in time, and takes a late confirmation only while nobody else has it", async () => {
    const { api } = await start({ deliveryConfirmMs: 60 });
    const thread = await createThread(api);
    const id = await say(api, thread, "Please look");
    const lost = await wait(api, "agent-a");
    expect(idsOf(lost)).toEqual([id]);
    expect((await read(api, thread)).messages[0]?.readAt).toBeNull();
    // Set aside: nobody else gets it meanwhile, and a wait that is open gets it as soon as the time is up.
    const second = await wait(api, "agent-b", 5000);
    expect(idsOf(second)).toEqual([id]);
    expect((await confirm(api, thread, lost.deliveryId, [id], "agent-a")).messageIds).toEqual([]);
    expect((await confirm(api, thread, second.deliveryId, [id], "agent-b")).messageIds).toEqual([id]);

    const next = await say(api, thread, "And this");
    const late = await wait(api, "agent-a");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await confirm(api, thread, late.deliveryId, [next], "agent-a")).messageIds).toEqual([next]);
    expect(await receive(api, "agent-b")).toEqual([]);
  });

  it("answers a repeated confirmation the same, and marks nothing twice", async () => {
    const { api } = await start();
    const thread = await createThread(api);
    const id = await say(api, thread, "Please look");
    const handed = await wait(api);
    const first = await confirm(api, thread, handed.deliveryId, [id]);
    const again = await confirm(api, thread, handed.deliveryId, [id]);
    expect(again.messageIds).toEqual([id]);
    expect(again.thread.messages).toEqual(first.thread.messages);
  });

  it("keeps what waits, what was read and what was confirmed over a restart", async () => {
    const before = await start();
    const thread = await createThread(before.api);
    const first = await say(before.api, thread, "One");
    expect(await receive(before.api)).toEqual([first]);
    const second = await say(before.api, thread, "Two");
    const unconfirmed = await wait(before.api);
    expect(idsOf(unconfirmed)).toEqual([second]);
    const third = await say(before.api, thread, "Three");
    await before.service.close();

    const { api } = await start({ projectRoot: before.projectRoot });
    // The confirmation that was on its way still counts, once.
    expect((await confirm(api, thread, unconfirmed.deliveryId, [second])).messageIds).toEqual([second]);
    expect(await receive(api, "agent-b")).toEqual([third]);
    expect((await confirm(api, thread, unconfirmed.deliveryId, [second])).messageIds).toEqual([second]);
    expect(await receive(api)).toEqual([]);
  });

  it("never hides a message added while the agent worked behind the agent's done", async () => {
    const { api } = await start();
    for (const author of ["agent", undefined]) {
      const thread = await createThread(api);
      const first = await say(api, thread, "Make it blue");
      expect(await receive(api)).toEqual([first]);
      expect(await setStatus(api, thread, "working", author)).toBe("working");
      const second = await say(api, thread, "And larger");
      await say(api, thread, "It is blue", { author: { kind: "agent", name: "agent-a" } });
      expect(await setStatus(api, thread, "done", author)).toBe("open");
      expect(await receive(api)).toEqual([second]);
      expect(await setStatus(api, thread, "done", author)).toBe("done");
      expect(await receive(api)).toEqual([]);
    }
  });

  it("hands over a message in a thread at work without waiting for its end, and keeps the thread open for an agent that skips working", async () => {
    const { api } = await start();
    const thread = await createThread(api);
    await say(api, thread, "Make it blue");
    await receive(api);
    const second = await say(api, thread, "And larger");
    expect(await setStatus(api, thread, "needs-info", "agent")).toBe("open");
    await setStatus(api, thread, "working", "agent");
    expect(await receive(api)).toEqual([second]);
  });

  it("leaves a thread the user put aside alone until the user writes again", async () => {
    const { api } = await start();
    const thread = await createThread(api);
    const first = await say(api, thread, "Never mind");
    expect(await setStatus(api, thread, "done")).toBe("done");
    expect(await receive(api)).toEqual([]);
    const second = await say(api, thread, "It does matter");
    expect(await receive(api)).toEqual([first, second]);
  });

  it("leaves a claimed thread to the agent that claimed it, and narrows a wait to one thread", async () => {
    const { api } = await start();
    const [one, other] = [await createThread(api), await createThread(api)];
    const id = await say(api, one, "Please look");
    await api.call("POST", `/threads/${one}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect(await receive(api, "agent-b")).toEqual([]);
    expect((await confirm(api, one, "delivery-by-hand", [id], "agent-b")).messageIds).toEqual([]);
    expect(idsOf(await wait(api, "agent-a", 0, { threadId: other }))).toEqual([]);
    expect(idsOf(await wait(api, "agent-a", 0, { after: "2030-01-01T00:00:00.000Z" }))).toEqual([]);
    expect(await receive(api, "agent-a")).toEqual([id]);
  });

  it("does not hand the built-in agent's messages out, and notes when it had them", async () => {
    const test = await start();
    const { api, claude, service } = test;
    const thread = await createThread(api, CLAUDE);
    const earlier = await say(api, thread, "For whoever comes");
    await say(api, thread, "Built-in, please", { runAgent: true });
    const stored = await read(api, thread);
    expect(stored.messages[1]).toMatchObject({ readBy: "Claude Code" });
    expect(stored.messages[1]?.readAt).toBeTruthy();
    // A first turn is told only what it is sent: what waits for an agent from outside goes on waiting, until the turn is over.
    expect(claude.session().sent[0]?.text).not.toContain("For whoever comes");
    expect(stored.messages[0]?.readAt).toBeNull();
    expect(await receive(api)).toEqual([]);
    claude.session().reply("Done");
    await expect.poll(() => service.turns()).toEqual([]);
    expect(await receive(api, "agent-a")).toEqual([earlier]);
  });

  it("gives the built-in agent what still waited, when the product says so, and hands it to nobody else", async () => {
    const { api, claude, service } = await start({ passOnUnread: true });
    const thread = await createThread(api, CLAUDE);
    await say(api, thread, "Make the heading larger");
    await say(api, thread, "Please take this one", { runAgent: true });
    // It is a request still, and not part of a conversation that is over.
    expect(claude.session().sent[0]?.text).toBe(
      "Earlier messages of the user in this thread that no agent has acted on yet. Act on them too:\n\nMake the heading larger\n\nThe message to act on:\n\nPlease take this one",
    );
    claude.session().reply("Done");
    await expect.poll(() => service.turns()).toEqual([]);
    expect(await receive(api)).toEqual([]);
    await say(api, thread, "And blue", { runAgent: true });
    expect(claude.session().sent[1]?.text).not.toContain("Make the heading larger");
  });

  it("counts a message as read when the built-in agent got it as text with a new conversation", async () => {
    const { api, claude, codex, service } = await start();
    const thread = await createThread(api, CLAUDE);
    await say(api, thread, "Start", { runAgent: true });
    claude.session().reply("Started");
    await expect.poll(() => service.turns()).toEqual([]);
    const waiting = await say(api, thread, "Make the heading larger");
    await api.call("POST", `/threads/${thread}/agent`, { agent: { ...CLAUDE, agent: "codex" } });
    await say(api, thread, "Please do that", { runAgent: true });
    expect(codex.session().sent[0]?.text).toContain("Make the heading larger");
    expect((await read(api, thread)).messages.find(({ id }) => id === waiting)).toMatchObject({ readBy: "Codex" });
    codex.session().reply("Done");
    await expect.poll(() => service.turns()).toEqual([]);
    expect(await receive(api)).toEqual([]);
  });

  it("opens threads of an older daemon as they are, and hands over only what nobody answered", async () => {
    const seed = await startService();
    const at = "2026-01-01T00:00:00.000Z";
    const old = (id: string, status: Thread["status"], authors: readonly ("user" | "agent")[]) => ({
      schemaVersion: 1, id, kind: "chat", title: "", status, anchor: null, choice: null, agent: null, claim: null, lastTurnId: null, createdAt: at, updatedAt: at,
      messages: authors.map((kind, index) => ({ id: `${id}-m${index}`, author: { kind, name: null }, text: "Text", createdAt: at, context: null, attachments: [], turnId: null })),
    });
    const threads = [old("old-answered", "open", ["user", "agent"]), old("old-open", "open", ["user", "agent", "user", "user"]), old("old-done", "done", ["user"]), old("old-work", "working", ["user"])];
    for (const thread of threads) {
      await mkdir(join(seed.dataDirectory, "threads", thread.id), { recursive: true });
      await writeFile(join(seed.dataDirectory, "threads", thread.id, "thread.json"), JSON.stringify(thread));
    }
    const { api } = await start({ projectRoot: seed.projectRoot });
    const before = await readFile(join(seed.dataDirectory, "threads", "old-done", "thread.json"), "utf8");
    expect((await read(api, "old-answered")).messages[0]).not.toHaveProperty("readAt");
    expect(await receive(api)).toEqual(["old-open-m2", "old-open-m3"]);
    expect(await receive(api)).toEqual([]);
    expect(await readFile(join(seed.dataDirectory, "threads", "old-done", "thread.json"), "utf8")).toBe(before);
  });
});

describe("who listens", () => {
  const names = async (api: TestApi) => ((await api.call("GET", "/outside-agents")).body.agents as { name: string }[]).map(({ name }) => name);

  it("knows an agent while it waits and for a short time after, then says it is gone", async () => {
    const { api, events } = await start({ listenerGraceMs: 150 });
    expect(await names(api)).toEqual([]);
    const waiting = wait(api, "Codex", 200);
    await expect.poll(() => names(api)).toEqual(["Codex"]);
    await waiting;
    // The next request of the same wait: not a change.
    await wait(api, "Codex", 100);
    expect(await names(api)).toEqual(["Codex"]);
    await expect.poll(() => names(api)).toEqual([]);
    const said = events.flatMap((event) => (event.type === "outside-agents.updated" ? [event.agents.map(({ name }) => name)] : []));
    expect(said).toEqual([["Codex"], []]);
  });

  it("ends the open waits when the service closes", async () => {
    const { api, service } = await start();
    const waiting = wait(api, "Codex", 20_000);
    await expect.poll(() => names(api)).toEqual(["Codex"]);
    await service.close();
    expect(await waiting).toMatchObject({ deliveryId: null, deliveries: [] });
  });
});

describe("who gets the messages", () => {
  const OUTSIDE = { recipient: "outside" };

  it("refuses to start the built-in agent while an agent from outside is chosen, and stores nothing for it", async () => {
    const { api, claude, events } = await start();
    const thread = await createThread(api, CLAUDE);
    expect((await api.call("POST", "/defaults", OUTSIDE)).body).toEqual({ schemaVersion: 1, defaults: { agent: CLAUDE, recipient: "outside" } });
    expect(events.at(-1)).toMatchObject({ type: "defaults.updated", defaults: OUTSIDE });
    const refused = await api.post(thread, { text: "Go", author: { kind: "user", name: null }, runAgent: true, clientMessageId: "client-refused" });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "outside_agent_chosen" } } });
    expect((await read(api, thread)).messages).toEqual([]);
    const id = await say(api, thread, "Go");
    expect(claude.sessions).toHaveLength(0);

    // Back to the built-in agent: it does not start by itself, and the message still waits.
    await api.call("POST", "/defaults", { recipient: "built-in" });
    expect(claude.sessions).toHaveLength(0);
    expect(await receive(api)).toEqual([id]);
    await say(api, thread, "Now you", { runAgent: true });
    expect(claude.sessions).toHaveLength(1);
  });

  it("keeps the choice through every other write of the defaults, and what a newer version wrote", async () => {
    const seed = await startService();
    await mkdir(seed.dataDirectory, { recursive: true });
    const file = join(seed.dataDirectory, "defaults.json");
    await writeFile(file, JSON.stringify({ schemaVersion: 1, agent: CLAUDE, later: { kept: true } }));
    const { api } = await start({ projectRoot: seed.projectRoot });
    expect((await api.call("GET", "/defaults")).body.defaults).toEqual({ agent: CLAUDE });
    await api.call("POST", "/defaults", OUTSIDE);
    const codex = { ...CLAUDE, agent: "codex" };
    const thread = await createThread(api, codex);
    await api.call("POST", `/threads/${thread}/agent`, { agent: CLAUDE });
    await api.call("POST", "/defaults", { agent: codex });
    await Promise.all([api.call("POST", "/defaults", { agent: CLAUDE }), api.call("POST", "/defaults", OUTSIDE), createThread(api, CLAUDE)]);
    expect((await api.call("GET", "/defaults")).body.defaults).toEqual({ agent: CLAUDE, ...OUTSIDE });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ schemaVersion: 1, agent: CLAUDE, ...OUTSIDE, later: { kept: true } });
    expect((await api.call("POST", "/defaults", { recipient: "nobody" })).status).toBe(400);
  });
});

describe("which side a thread belongs to", () => {
  const choose = (api: TestApi, recipient: Recipient) => api.call("POST", "/defaults", { recipient });
  const run = (api: TestApi, threadId: string, text: string, more: Record<string, unknown> = {}) => say(api, threadId, text, { runAgent: true, ...more });
  const tryRun = (api: TestApi, threadId: string, more: Record<string, unknown> = {}) =>
    api.post(threadId, { text: "Go", author: { kind: "user", name: null }, runAgent: true, clientMessageId: "client-refused", ...more });

  it("keeps the project's choice of when it was made, or the side it was made with", async () => {
    const { api } = await start();
    expect(await read(api, await createThread(api))).not.toHaveProperty("recipient");
    await choose(api, "outside");
    const outside = await createThread(api);
    await choose(api, "built-in");
    expect((await read(api, outside)).recipient).toBe("outside");
    expect((await read(api, await createThread(api))).recipient).toBe("built-in");
    const named = await api.call("POST", "/threads", { kind: "chat", recipient: "outside" });
    expect(threadSchema.parse(named.body.thread).recipient).toBe("outside");
  });

  it("lets the built-in agent go on in its own thread after the project chose an agent from outside", async () => {
    const { api, claude, service } = await start({ passOnUnread: true });
    await choose(api, "built-in");
    const thread = await createThread(api, CLAUDE);
    await run(api, thread, "Start");
    claude.session().reply("Started");
    await expect.poll(() => service.turns()).toEqual([]);
    await choose(api, "outside");
    // A message stored there without a turn is the built-in agent's as well: nobody outside gets it.
    await say(api, thread, "Also the footer");
    expect(await receive(api)).toEqual([]);
    await run(api, thread, "Go on");
    expect(claude.session().sent[1]?.text).toContain("Also the footer");
    expect((await read(api, thread)).messages.filter(({ author }) => author.kind === "user").map(({ readBy }) => readBy)).toEqual(["Claude Code", "Claude Code", "Claude Code"]);
  });

  it("refuses the built-in agent in a thread of an agent from outside, whatever the project chose since", async () => {
    const { api, claude } = await start();
    await choose(api, "outside");
    const thread = await createThread(api, CLAUDE);
    await choose(api, "built-in");
    expect(await tryRun(api, thread)).toMatchObject({ status: 409, body: { error: { code: "outside_agent_chosen" } } });
    expect((await read(api, thread)).messages).toEqual([]);
    const id = await say(api, thread, "Please look");
    expect(await receive(api)).toEqual([id]);
    expect(claude.sessions).toHaveLength(0);
  });

  it("goes by who answered last in a thread without a side, and a line of the daemon's own is no answer", async () => {
    const { api, claude, service } = await start();
    const [mine, theirs] = [await createThread(api, CLAUDE), await createThread(api, CLAUDE)];
    await run(api, mine, "Start");
    claude.session().reply("Started");
    await expect.poll(() => service.turns()).toEqual([]);
    await service.store.update(mine, (current) => ({
      ...current,
      messages: [...current.messages, { id: "note-000001", author: { kind: "agent", name: null }, text: "Undid 1 file.", createdAt: current.createdAt, context: null, attachments: [], turnId: null }],
    }));
    await say(api, theirs, "Please look");
    await receive(api);
    await api.post(theirs, { text: "Done", author: { kind: "agent", name: "agent-a" }, runAgent: false, clientMessageId: "agent-000001" });

    await choose(api, "outside");
    await run(api, mine, "Go on");
    claude.session().reply("Done");
    await expect.poll(() => service.turns()).toEqual([]);
    await say(api, mine, "Stored only");
    expect(await receive(api)).toEqual([]);
    await choose(api, "built-in");
    expect((await tryRun(api, theirs)).status).toBe(409);
    const next = await say(api, theirs, "And this");
    expect(await receive(api)).toEqual([next]);
  });

  it("moves one thread to the built-in agent when the user says so, with what was said, and leaves the project's choice", async () => {
    const { api, claude, service } = await start({ passOnUnread: true });
    await choose(api, "outside");
    const [thread, other] = [await createThread(api, CLAUDE), await createThread(api, CLAUDE)];
    const had = await say(api, thread, "Make the heading larger");
    expect(await receive(api)).toEqual([had]);
    const waiting = await say(api, thread, "And blue");
    expect((await tryRun(api, thread, { runAgent: false, moveTo: "built-in" })).status).toBe(400);

    await run(api, thread, "Please take this one.", { moveTo: "built-in" });
    expect(claude.session().sent[0]?.text).toMatch(/Make the heading larger[^]*And blue[^]*Please take this one\./);
    const moved = await read(api, thread);
    expect(moved.recipient).toBe("built-in");
    expect(moved.messages.find(({ id }) => id === had)).toMatchObject({ readBy: "agent-a" });
    expect(moved.messages.find(({ id }) => id === waiting)).toMatchObject({ readBy: "Claude Code" });
    expect((await api.call("GET", "/defaults")).body.defaults).toMatchObject({ recipient: "outside" });
    expect((await read(api, other)).recipient).toBe("outside");
    claude.session().reply("Done");
    await expect.poll(() => service.turns()).toEqual([]);
    expect(await receive(api)).toEqual([]);
    // Moved once: the next message needs no more than any other in its thread, and repeats nothing.
    await run(api, thread, "Thanks");
    expect(claude.session().sent[1]?.text).not.toContain("And blue");
  });

  it("passes the conversation on with the next message when the first start after a move fails", async () => {
    const { api, claude, service } = await start({ passOnUnread: true });
    await choose(api, "outside");
    const thread = await createThread(api, CLAUDE);
    await say(api, thread, "Make the heading larger");
    await receive(api);
    await api.post(thread, { text: "It is larger now.", author: { kind: "agent", name: "agent-a" }, runAgent: false, clientMessageId: "agent-000002" });
    const waiting = await say(api, thread, "And blue");
    claude.startError = new Error("The CLI is broken");
    await run(api, thread, "Please take this one.", { moveTo: "built-in" });
    await expect.poll(() => service.turns()).toEqual([]);
    expect((await read(api, thread)).messages.find(({ id }) => id === waiting)?.readAt).toBeNull();

    claude.startError = null;
    await run(api, thread, "Again, please.");
    expect(claude.session().sent[0]?.text).toMatch(/> It is larger now\.[^]*Act on them too:\n\nAnd blue\n\n[^]*Again, please\./);
  });

  it("gives a message to one side when the thread moves while an agent from outside is being handed it", async () => {
    const { api, claude } = await start({ passOnUnread: true });
    await choose(api, "outside");
    const thread = await createThread(api, CLAUDE);
    const id = await say(api, thread, "Make the heading larger");
    const handed = await wait(api);
    expect(idsOf(handed)).toEqual([id]);
    await run(api, thread, "Please take this one.", { moveTo: "built-in" });
    expect((await confirm(api, thread, handed.deliveryId, [id])).messageIds).toEqual([]);
    expect(claude.session().sent[0]?.text).toContain("Make the heading larger");
  });

  it("leaves a thread where it was when the built-in agent cannot start", async () => {
    const { api } = await start();
    await choose(api, "outside");
    const [bare, claimed] = [await createThread(api), await createThread(api, CLAUDE)];
    const id = await say(api, bare, "Please look");
    expect((await tryRun(api, bare, { moveTo: "built-in" })).body).toMatchObject({ error: { code: "agent_not_set" } });
    await api.call("POST", `/threads/${claimed}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect((await tryRun(api, claimed, { moveTo: "built-in" })).body).toMatchObject({ error: { code: "thread_claimed" } });
    expect([(await read(api, bare)).recipient, (await read(api, claimed)).recipient]).toEqual(["outside", "outside"]);
    expect(await receive(api)).toEqual([id]);
  });

  it("closes a thread the user closes, also while a message waits in it, and brings the message when the user writes again", async () => {
    const { api } = await start();
    await choose(api, "outside");
    const thread = await createThread(api);
    const first = await say(api, thread, "Please look");
    await setStatus(api, thread, "working", "agent");
    await setStatus(api, thread, "done", "user");
    expect((await read(api, thread)).status).toBe("done");
    expect(await receive(api)).toEqual([]);
    const second = await say(api, thread, "Do look");
    expect(await receive(api)).toEqual([first, second]);
  });

  it("keeps a thread's side over a restart", async () => {
    const before = await start();
    await choose(before.api, "outside");
    const thread = await createThread(before.api, CLAUDE);
    await choose(before.api, "built-in");
    await before.service.close();
    const { api } = await start({ projectRoot: before.projectRoot });
    expect((await read(api, thread)).recipient).toBe("outside");
    expect((await tryRun(api, thread)).status).toBe(409);
  });
});
