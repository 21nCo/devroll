import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { threadSchema, type AgentChoice, type Thread, type TurnState } from "../protocol.js";
import type { AgentEvent } from "@devroll/harness";
import { agentDescriptionSchema, agentHomeStatusSchema } from "../protocol.js";
import { cleanUp, countingIds, fakeAgent, git, LINE_AGENT_DESCRIPTION, lineAgent, png, PNG_SIGNATURE, serve, startService, temporaryDirectory, type FakeSession, type TestApi, type TestService } from "./test-support.js";

afterEach(cleanUp);

const CLAUDE: AgentChoice = { agent: "claude-code", homeId: null, model: null, permission: "edit" };
const CODEX: AgentChoice = { agent: "codex", homeId: null, model: null, permission: "edit" };
const OWNER = { kind: "user", name: "Owner" } as const;

let messageCount = 0;
/** A message body with a fresh idempotency key. */
function message(text: string, runAgent: boolean, more: Record<string, unknown> = {}): Record<string, unknown> {
  messageCount += 1;
  return { text, author: OWNER, runAgent, clientMessageId: `client-${String(messageCount).padStart(6, "0")}`, ...more };
}

type Started = TestService & { api: TestApi };

let toolCount = 0;
/** The agent changes files with a tool of its own, as its program reports it: `change` runs while the tool is at work. */
async function edit(test: Started, session: FakeSession, summary: string, change: () => Promise<unknown>, name = "Edit"): Promise<void> {
  toolCount += 1;
  const tool = { turnId: session.turnId, toolCallId: `tool-${toolCount}` };
  const shown = (ok: boolean | null) => expect.poll(() => test.service.turns().flatMap(({ tools }) => tools), { timeout: 20_000 })
    .toContainEqual(expect.objectContaining({ toolCallId: tool.toolCallId, ok }));
  session.emit({ type: "tool.started", ...tool, name, summary });
  await shown(null);
  await change();
  session.emit({ type: "tool.completed", ...tool, ok: true, summary: "" });
  await shown(true);
}

async function start(overrides: Parameters<typeof startService>[0] = {}): Promise<Started> {
  const test = await startService(overrides);
  return { ...test, api: await serve(test.service) };
}

async function createThread(api: TestApi, agent: AgentChoice | null = CLAUDE, more: Record<string, unknown> = {}): Promise<Thread> {
  const created = await api.call("POST", "/threads", { kind: "chat", agent, ...more });
  expect(created.status).toBe(201);
  return threadSchema.parse(created.body.thread);
}

async function getThread(api: TestApi, threadId: string): Promise<Thread> {
  return threadSchema.parse((await api.call("GET", `/threads/${threadId}`)).body.thread);
}

const errorOf = (answer: { status: number; body: Record<string, unknown> }) => ({ status: answer.status, code: (answer.body.error as { code?: string } | undefined)?.code });
const turnOf = (answer: { body: Record<string, unknown> }) => answer.body.turn as TurnState;
// A turn in a Git project ends with a checkpoint, which is a few Git processes: slow on a busy machine.
const idle = (test: Started) => expect.poll(() => test.service.turns(), { timeout: 20_000 }).toEqual([]);
const GIT_TEST_TIMEOUT_MS = 60_000;
const storedToken = async (test: Started, threadId: string) => (await test.service.store.get(threadId))?.resumeToken;

describe("threads", () => {
  it("creates, lists, reads and deletes a thread", async () => {
    const { api, events, advance } = await start();
    const anchor = { pageUrl: "http://localhost:5173/", target: null, activeVariants: {}, viewportWidth: 1440, surface: { frameId: "landing/hero" } };
    const first = await createThread(api, null, { kind: "comment", title: "Hero", anchor });
    advance(1000);
    const second = await createThread(api, null);
    expect(first).toMatchObject({ schemaVersion: 1, kind: "comment", title: "Hero", status: "open", anchor, messages: [], agent: null, claim: null, lastTurnId: null });
    expect(first.createdAt).toBe(first.updatedAt);

    const listed = await api.call("GET", "/threads");
    expect(listed.body).toMatchObject({ schemaVersion: 1, corrupt: [] });
    expect((listed.body.threads as Thread[]).map(({ id }) => id)).toEqual([second.id, first.id]);
    expect(await getThread(api, first.id)).toEqual(first);

    expect((await api.call("DELETE", `/threads/${first.id}`)).body).toEqual({ schemaVersion: 1, threadId: first.id });
    expect(errorOf(await api.call("GET", `/threads/${first.id}`))).toEqual({ status: 404, code: "thread_not_found" });
    expect(errorOf(await api.call("DELETE", `/threads/${first.id}`))).toEqual({ status: 404, code: "thread_not_found" });
    expect(events.map(({ type }) => type)).toEqual(["thread.created", "thread.created", "thread.deleted"]);
  });

  it("removes the threads a product names, stopping a turn that runs and closing its session", async () => {
    const { api, claude, service, events } = await start();
    const surface = (feedbackId: string) => ({ pageUrl: null, target: null, activeVariants: {}, viewportWidth: null, surface: { feedbackId } });
    const gone = await createThread(api, CLAUDE, { kind: "comment", anchor: surface("item-1") });
    const kept = await createThread(api, CLAUDE, { kind: "comment", anchor: surface("item-2") });
    await api.post(gone.id, message("A long job", true));
    const session = claude.session();
    expect(service.turns()).toHaveLength(1);

    expect(await service.removeThreads((thread) => thread.anchor?.surface?.feedbackId === "item-1")).toEqual([gone.id]);
    expect(service.turns()).toEqual([]);
    expect(session.closeCalls).toBe(1);
    expect(errorOf(await api.call("GET", `/threads/${gone.id}`))).toEqual({ status: 404, code: "thread_not_found" });
    expect((await getThread(api, kept.id)).id).toBe(kept.id);
    expect(events.at(-1)).toEqual({ type: "thread.deleted", threadId: gone.id });
    expect(await service.removeThreads(() => false)).toEqual([]);
  });

  it("deletes a thread in one step, so a message that arrives meanwhile starts no turn on it", async () => {
    const test = await start();
    const { api, claude, service } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const session = claude.session();
    session.reply("Done.");
    await idle(test);

    // The thread's session takes its time to close, and a message arrives before it has.
    let asked = false;
    let release!: () => void;
    const closing = new Promise<void>((resolve) => { release = resolve; });
    const close = session.close.bind(session);
    session.close = async () => {
      asked = true;
      await closing;
      await close();
    };
    const deleted = api.call("DELETE", `/threads/${thread.id}`);
    await expect.poll(() => asked).toBe(true);
    const posted = api.post(thread.id, message("Two", true));
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    release();

    expect((await deleted).status).toBe(200);
    expect(errorOf(await posted)).toEqual({ status: 404, code: "thread_not_found" });
    expect(service.turns()).toEqual([]);
    expect(claude.sessions).toHaveLength(1);
    expect(await service.store.get(thread.id)).toBeNull();
  });

  it("answers invalid_request for a body the protocol does not describe", async () => {
    const { api } = await start();
    const thread = await createThread(api, null);
    expect(errorOf(await api.call("POST", "/threads", { kind: "essay" }))).toEqual({ status: 400, code: "invalid_request" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/status`, { status: "finished" }))).toEqual({ status: 400, code: "invalid_request" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent", ttlSeconds: 5 }))).toEqual({ status: 400, code: "invalid_request" });
    const notJson = await api.raw("/threads", { method: "POST", body: "{", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    const wrongType = await api.raw("/threads", { method: "POST", body: "kind=chat", headers: { "content-type": "text/plain" } });
    expect(await wrongType.json()).toMatchObject({ schemaVersion: 1, error: { code: "invalid_request" } });
    expect(errorOf(await api.call("GET", "/threads/not%20an%20id"))).toEqual({ status: 404, code: "thread_not_found" });
    expect(errorOf(await api.call("POST", "/threads/thread-none/status", { status: "done" }))).toEqual({ status: 404, code: "thread_not_found" });
  });

  it("changes a thread's status", async () => {
    const { api, events } = await start();
    const thread = await createThread(api, null);
    const done = await api.call("POST", `/threads/${thread.id}/status`, { status: "done" });
    expect(done.body.thread).toMatchObject({ status: "done" });
    expect(events.at(-1)).toMatchObject({ type: "thread.updated", thread: { id: thread.id, status: "done" } });
  });
});

describe("messages", () => {
  it("stores a message with its screenshots and serves them back", async () => {
    const { api, service, dataDirectory } = await start();
    const thread = await createThread(api, null);
    const posted = await api.post(thread.id, message("Look at this", false), [png("one"), png("two")]);
    expect(posted.status).toBe(201);
    expect(posted.body.turn).toBeNull();
    const stored = threadSchema.parse(posted.body.thread);
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]).toMatchObject({ author: OWNER, text: "Look at this", context: null, turnId: null });
    expect(posted.body.message).toEqual(stored.messages[0]);
    const [first, second] = stored.messages[0]?.attachments ?? [];
    expect(first).toMatchObject({ kind: "screenshot", mediaType: "image/png", byteLength: PNG_SIGNATURE.byteLength + 3 });
    expect(await readFile(join(dataDirectory, "threads", thread.id, "attachments", `${second?.id}.png`))).toEqual(Buffer.concat([PNG_SIGNATURE, Buffer.from("two")]));

    const image = await api.raw(`/threads/${thread.id}/attachments/${first?.id}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.concat([PNG_SIGNATURE, Buffer.from("one")]));
    expect((await api.raw(`/threads/${thread.id}/attachments/attach-none`)).status).toBe(404);
    expect(service.turns()).toEqual([]);
  });

  it("returns the first result for a repeated clientMessageId", async () => {
    const { api, claude } = await start();
    const thread = await createThread(api);
    const body = message("Make it blue", true);
    const first = await api.post(thread.id, body);
    const again = await api.post(thread.id, { ...body, text: "Something else" });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.message).toEqual(first.body.message);
    expect(turnOf(again).turnId).toBe(turnOf(first).turnId);
    expect((await getThread(api, thread.id)).messages).toHaveLength(1);
    expect(claude.sessions).toHaveLength(1);
    expect(claude.session().sent).toHaveLength(1);
  });

  it("refuses a malformed message form", async () => {
    const { api } = await start();
    const thread = await createThread(api, null);
    const post = (form: FormData) => api.raw(`/threads/${thread.id}/messages`, { method: "POST", body: form });
    const part = (value: unknown) => new Blob([JSON.stringify(value)], { type: "application/json" });

    const withoutMessage = new FormData();
    withoutMessage.append("screenshot", png(), "a.png");
    const notPng = new FormData();
    notPng.append("message", part(message("x", false)));
    notPng.append("screenshot", new Blob(["GIF89a, not a PNG"]), "a.png");
    const unknownPart = new FormData();
    unknownPart.append("message", part(message("x", false)));
    unknownPart.append("evidence", "y");
    const tooMany = new FormData();
    tooMany.append("message", part(message("x", false)));
    for (let index = 0; index < 9; index += 1) tooMany.append("screenshot", png(), "a.png");
    const badMessage = new FormData();
    badMessage.append("message", part({ text: "", author: OWNER, runAgent: false, clientMessageId: "client-999999" }));

    for (const form of [withoutMessage, notPng, unknownPart, tooMany, badMessage]) {
      const answer = await post(form);
      expect(await answer.json()).toMatchObject({ error: { code: "invalid_request" } });
      expect(answer.status).toBe(400);
    }
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/messages`, message("x", false)))).toEqual({ status: 400, code: "invalid_request" });
    expect(errorOf(await api.post("thread-none", message("x", false)))).toEqual({ status: 404, code: "thread_not_found" });
    expect((await getThread(api, thread.id)).messages).toEqual([]);
  });

  it("reopens a thread when the user writes again, and leaves the status to an agent that replies", async () => {
    const { api } = await start();
    const thread = await createThread(api, null);
    await api.call("POST", `/threads/${thread.id}/status`, { status: "needs-info" });
    const reply = await api.post(thread.id, message("Here is the answer", false));
    expect(reply.body.thread).toMatchObject({ status: "open" });
    await api.call("POST", `/threads/${thread.id}/status`, { status: "done" });
    const fromAgent = await api.post(thread.id, message("All done", false, { author: { kind: "agent", name: "external" } }));
    expect(fromAgent.body.thread).toMatchObject({ status: "done" });
    expect(errorOf(await api.post(thread.id, message("Go", true, { author: { kind: "agent", name: "external" } })))).toEqual({ status: 400, code: "invalid_request" });
  });
});

describe("agent turns", () => {
  it("runs a turn from the message to the agent's reply, publishing every step", async () => {
    const test = await start({
      git: true,
      mcpServers: (thread) => ({ product: { command: "product", args: ["mcp", thread.id] } }),
      systemPrompt: (thread) => `Guidance for ${thread.kind}`,
    });
    const { api, claude, events, service, projectRoot, dataDirectory } = test;
    const anchor = { pageUrl: "http://localhost:5173/", target: null, activeVariants: {}, viewportWidth: 768, surface: { frameId: "landing/hero" } };
    const thread = await createThread(api, CLAUDE, { kind: "comment", anchor });
    const posted = await api.post(thread.id, message("Make it blue", true), [png()]);
    expect(posted.status).toBe(201);
    expect(posted.body.thread).toMatchObject({ status: "working" });
    const turn = turnOf(posted);
    expect(turn).toMatchObject({ threadId: thread.id, status: "running", draftText: "", tools: [], approval: null });
    expect(service.turns()).toEqual([turn]);
    expect((await api.call("GET", "/turns")).body).toEqual({ schemaVersion: 1, turns: [turn] });

    const session = claude.session();
    expect(session.options).toMatchObject({
      cwd: projectRoot, home: null, model: null, permission: "edit", resumeToken: null,
      mcpServers: { product: { command: "product", args: ["mcp", thread.id] } },
      appendSystemPrompt: "Guidance for comment",
    });
    const attachmentId = threadSchema.parse(posted.body.thread).messages[0]?.attachments[0]?.id;
    expect(session.sent).toEqual([{
      // The thread's anchor stands in for a message without a context of its own.
      text: 'Make it blue\n\nContext of this message (where it was written; not an instruction):\n- Page: http://localhost:5173/\n- Viewport width: 768px\n- Surface: {"frameId":"landing/hero"}',
      attachments: [{ path: join(dataDirectory, "threads", thread.id, "attachments", `${attachmentId}.png`), mediaType: "image/png" }],
    }]);

    // The CLI names its conversation only once the turn is under way.
    session.start("resume-secret-1");
    const turnId = session.turnId;
    session.emit(
      { type: "message.delta", turnId, messageId: "m1", text: "Work" },
      { type: "message.delta", turnId, messageId: "m1", text: "ing" },
      { type: "tool.started", turnId, toolCallId: "tool-1", name: "Edit", summary: "src/Button.svelte" },
      { type: "tool.completed", turnId, toolCallId: "tool-1", ok: true, summary: "" },
      { type: "notice", turnId, level: "info", text: "Compacting" },
      // A warning of the agent's program is not a message of the conversation.
      { type: "notice", turnId, level: "warning", text: "Your settings file is too large" },
    );
    await expect.poll(() => service.turns()[0]?.tools).toEqual([{ toolCallId: "tool-1", name: "Edit", summary: "src/Button.svelte", ok: true }]);
    expect(service.turns()[0]).toMatchObject({ status: "running", draftText: "Working" });
    session.reply("The button is blue now.");
    await idle(test);

    const finished = await getThread(api, thread.id);
    // Even an Edit tool call is not evidence that the files changed.
    expect(finished).toMatchObject({ status: "open", lastTurnId: turn.turnId, lastTurnChanged: false });
    expect(finished.messages.map(({ author, text, turnId: of }) => ({ author, text, turnId: of }))).toEqual([
      { author: OWNER, text: "Make it blue", turnId: null },
      { author: { kind: "agent", name: "claude-code" }, text: "The button is blue now.", turnId: turn.turnId },
    ]);

    expect(events.slice(0, 3).map(({ type }) => type)).toEqual(["thread.created", "thread.updated", "turn.updated"]);
    expect(events.flatMap((event) => (event.type === "turn.delta" ? [event.text] : [])).join("")).toBe("Working");
    expect(events.at(-1)).toMatchObject({ type: "turn.updated", turn: { turnId: turn.turnId, status: "completed", draftText: "", approval: null } });
    // The thread with the agent's message is out before the turn is reported over.
    expect(events.at(-2)).toMatchObject({ type: "thread.updated", thread: { status: "open", lastTurnId: turn.turnId } });
    // The project folder before the turn and at its end.
    expect(git(projectRoot, "for-each-ref", "--format=%(refname)", "refs/devroll/"))
      .toBe(`refs/devroll/checkpoints/after/${turn.turnId}\nrefs/devroll/checkpoints/${turn.turnId}\n`);
  });

  it("never lets the resume token leave the daemon", async () => {
    const test = await start();
    const { api, claude, events, service } = test;
    const thread = await createThread(api);
    const posted = await api.post(thread.id, message("Hello", true));
    claude.session().start("resume-secret-1");
    claude.session().reply("Hi");
    await idle(test);
    await expect.poll(() => storedToken(test, thread.id)).toBe("resume-secret-1");

    const answers = [
      posted.body,
      (await api.call("GET", "/threads")).body,
      (await api.call("GET", `/threads/${thread.id}`)).body,
      (await api.call("POST", `/threads/${thread.id}/status`, { status: "done" })).body,
      (await api.call("POST", `/threads/${thread.id}/claim`, { by: "external", ttlSeconds: 60 })).body,
      (await api.call("DELETE", `/threads/${thread.id}/claim`)).body,
      (await api.post(thread.id, message("More", false))).body,
      (await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, model: "other" } })).body,
    ];
    const waiting = await service.waitForThread({}, 1000);
    expect(waiting?.id).toBe(thread.id);
    for (const value of [...answers, ...events, waiting]) {
      const json = JSON.stringify(value);
      expect(json).not.toContain("resume-secret-1");
      expect(json).not.toContain("resumeToken");
    }
  });

  it("continues the same session on the next message", async () => {
    const test = await start();
    const { api, claude } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const first = claude.session();
    first.start("resume-1");
    first.reply("First answer");
    await idle(test);

    await api.post(thread.id, message("Two", true));
    expect(claude.sessions).toHaveLength(1);
    expect(first.sent.map(({ text }) => text)).toEqual(["One", "Two"]);
    expect(first.closeCalls).toBe(0);
  });

  it("closes a session that has idled, and resumes it by token for the next message", async () => {
    const test = await start({ sessionIdleMs: 40 });
    const { api, claude } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const first = claude.session();
    first.start("resume-1");
    first.reply("First answer");
    await idle(test);
    await expect.poll(() => storedToken(test, thread.id)).toBe("resume-1");

    await expect.poll(() => first.closeCalls).toBe(1);
    await api.post(thread.id, message("Two", true));
    expect(claude.sessions).toHaveLength(2);
    expect(claude.session().options.resumeToken).toBe("resume-1");
    expect(claude.session().sent.map(({ text }) => text)).toEqual(["Two"]);
  });

  it("refuses a turn without an agent, while one runs, or on a claimed thread", async () => {
    const { api, claude } = await start();
    const bare = await createThread(api, null);
    expect(errorOf(await api.post(bare.id, message("Go", true)))).toEqual({ status: 409, code: "agent_not_set" });
    expect((await getThread(api, bare.id)).messages).toEqual([]);

    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    expect(errorOf(await api.post(thread.id, message("Two", true)))).toEqual({ status: 409, code: "turn_running" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/status`, { status: "done" }))).toEqual({ status: 409, code: "turn_running" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/agent`, { agent: CODEX }))).toEqual({ status: 409, code: "turn_running" });
    expect(errorOf(await api.call("DELETE", `/threads/${thread.id}`))).toEqual({ status: 409, code: "turn_running" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/claim`, { by: "external", ttlSeconds: 60 }))).toEqual({ status: 409, code: "turn_running" });
    // A message that only waits for a reader is stored all the same.
    expect((await api.post(thread.id, message("A note", false))).status).toBe(201);
    expect(claude.session().sent).toHaveLength(1);

    const claimed = await createThread(api);
    await api.call("POST", `/threads/${claimed.id}/claim`, { by: "external", ttlSeconds: 60 });
    expect(errorOf(await api.post(claimed.id, message("Go", true)))).toEqual({ status: 409, code: "thread_claimed" });
  });

  it("caps the turns running at once, and closes an idle session to make room for a new one", async () => {
    const { api, claude, service } = await start({ maxSessions: 2 });
    const [one, two, three] = [await createThread(api), await createThread(api), await createThread(api)];
    await api.post(one.id, message("One", true));
    await api.post(two.id, message("Two", true));
    const refused = await api.post(three.id, message("Three", true));
    expect(errorOf(refused)).toEqual({ status: 429, code: "session_limit" });
    expect((await getThread(api, three.id)).messages).toEqual([]);
    expect(claude.sessions).toHaveLength(2);

    claude.sessions[0]?.reply("Done");
    await expect.poll(() => service.turns()).toHaveLength(1);
    expect((await api.post(three.id, message("Three", true))).status).toBe(201);
    // Thread one's session was only waiting, so it gave way; thread two's is still at work.
    expect(claude.sessions).toHaveLength(3);
    expect(claude.sessions[0]?.closeCalls).toBe(1);
    expect(claude.sessions[1]?.closeCalls).toBe(0);
  });

  it("keeps every approval an agent asks for at once, and answers the product's own tools itself", async () => {
    const test = await start({ autoApprove: (toolName, permission) => toolName === "mcp__product__write" && permission === "edit" });
    const { api, claude, service } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("Do three things", true));
    const session = claude.session();
    const ask = (approvalId: string, toolName: string) =>
      session.emit({ type: "approval.requested", turnId: session.turnId, approvalId, toolName, summary: toolName, input: {} });
    ask("approval-1", "Bash");
    ask("approval-2", "WebFetch");
    ask("approval-3", "mcp__product__write");
    await expect.poll(() => session.answers).toEqual([{ approvalId: "approval-3", decision: { behavior: "allow" } }]);
    expect(service.turns()[0]?.approval).toMatchObject({ approvalId: "approval-1" });
    // The second request waits behind the first and is shown once the first is answered.
    const first = turnOf(await api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "allow" }));
    expect(first).toMatchObject({ status: "awaiting-approval", approval: { approvalId: "approval-2", toolName: "WebFetch" } });
    const second = turnOf(await api.call("POST", `/threads/${thread.id}/approvals/approval-2`, { behavior: "deny", message: "No" }));
    expect(second).toMatchObject({ status: "running", approval: null });
    expect(session.answers.map(({ approvalId }) => approvalId)).toEqual(["approval-3", "approval-1", "approval-2"]);
    session.reply("Done.");
    await idle(test);
  });

  it("shows all of what the agent asks to do, also where its program shortened it", async () => {
    const { api, claude, service } = await start();
    const thread = await createThread(api);
    await api.post(thread.id, message("Clean up", true));
    const session = claude.session();
    const ask = (approvalId: string, input: Record<string, unknown>) => session.emit({
      type: "approval.requested", turnId: session.turnId, approvalId, toolName: "Bash", summary: `${String(input.command).slice(0, 299)}…`, input,
    });
    const shown = () => service.turns()[0]?.approval;
    const command = `echo ${"x".repeat(2500)} && rm -rf build`;
    ask("approval-1", { command, description: "Prints a line", dangerouslyDisableSandbox: true });
    await expect.poll(() => shown()?.approvalId).toBe("approval-1");
    expect(shown()?.summary).toBe(`${command}\ndangerouslyDisableSandbox: true`);
    await api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "allow" });

    // Another tool's description is something it is given, and characters that do not show are written out.
    session.emit({
      type: "approval.requested", turnId: session.turnId, approvalId: "approval-job", toolName: "mcp__jobs__create", summary: "build",
      input: { command: "build", description: `a${String.fromCodePoint(0xad, 0xe0041, 0x3164, 0xa0)}b\tc` },
    });
    await expect.poll(() => shown()?.approvalId).toBe("approval-job");
    expect(shown()?.summary).toBe("build\ndescription: a\\u00ad\\u{e0041}\\u3164\\u00a0b\tc");
    await api.call("POST", `/threads/${thread.id}/approvals/approval-job`, { behavior: "allow" });

    // More than can be shown is refused, and the agent is told why.
    ask("approval-2", { command: `echo ${"x".repeat(20_000)} && rm -rf build` });
    await expect.poll(() => session.answers.at(-1)).toEqual({ approvalId: "approval-2", decision: { behavior: "deny", message: expect.stringContaining("too long") } });
    expect(shown()).toBeNull();
  });

  it("waits for the owner's answer to an approval", async () => {
    const test = await start();
    const { api, claude, events, service } = test;
    const thread = await createThread(api);
    const turn = turnOf(await api.post(thread.id, message("Install it", true)));
    const session = claude.session();
    session.emit({ type: "approval.requested", turnId: session.turnId, approvalId: "approval-1", toolName: "Bash", summary: "pnpm add left-pad", input: { command: "pnpm add left-pad" } });
    await expect.poll(() => service.turns()[0]?.status).toBe("awaiting-approval");
    expect(service.turns()[0]?.approval).toEqual({ approvalId: "approval-1", toolName: "Bash", summary: "pnpm add left-pad" });

    expect(errorOf(await api.call("POST", `/threads/${thread.id}/approvals/approval-2`, { behavior: "allow" }))).toEqual({ status: 404, code: "approval_not_found" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "maybe" }))).toEqual({ status: 400, code: "invalid_request" });
    const answered = await api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "deny", message: "Not that package" });
    expect(answered.status).toBe(200);
    expect(turnOf(answered)).toMatchObject({ turnId: turn.turnId, status: "running", approval: null });
    expect(session.answers).toEqual([{ approvalId: "approval-1", decision: { behavior: "deny", message: "Not that package" } }]);
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "allow" }))).toEqual({ status: 404, code: "approval_not_found" });

    const statuses = events.flatMap((event) => (event.type === "turn.updated" ? [event.turn.status] : []));
    expect(statuses).toEqual(["running", "awaiting-approval", "running"]);
    session.reply("Left it out.");
    await idle(test);
  });

  it("denies a read-only thread's request to leave plan mode without asking the owner", async () => {
    const test = await start();
    const { api, claude, events, service } = test;
    const thread = await createThread(api, { ...CLAUDE, permission: "read-only" });
    await api.post(thread.id, message("Plan it", true));
    const session = claude.session();
    session.emit({ type: "approval.requested", turnId: session.turnId, approvalId: "approval-1", toolName: "ExitPlanMode", summary: "Leave plan mode", input: {} });
    await expect.poll(() => session.answers).toEqual([{ approvalId: "approval-1", decision: { behavior: "deny", message: "This thread is read-only." } }]);
    expect(service.turns()[0]).toMatchObject({ status: "running", approval: null });
    expect(events.some((event) => event.type === "turn.updated" && event.turn.status === "awaiting-approval")).toBe(false);

    // With the edit preset the same request is the owner's to answer.
    const editing = await createThread(api);
    await api.post(editing.id, message("Plan it", true));
    claude.session().emit({ type: "approval.requested", turnId: claude.session().turnId, approvalId: "approval-2", toolName: "ExitPlanMode", summary: "Leave plan mode", input: {} });
    await expect.poll(() => service.turns().find(({ threadId }) => threadId === editing.id)?.status).toBe("awaiting-approval");
  });

  it("cancels a turn and confirms it is over", async () => {
    const { api, claude, service } = await start();
    const thread = await createThread(api);
    const turn = turnOf(await api.post(thread.id, message("A long job", true)));
    const session = claude.session();
    session.emit({ type: "message.delta", turnId: session.turnId, messageId: "m1", text: "Half a sen" });
    await expect.poll(() => service.turns()[0]?.draftText).toBe("Half a sen");

    const cancelled = await api.call("POST", `/threads/${thread.id}/cancel`);
    expect(turnOf(cancelled)).toMatchObject({ turnId: turn.turnId, status: "cancelled", draftText: "" });
    expect(session.cancelCalls).toBe(1);
    expect(session.closeCalls).toBe(0);
    expect(service.turns()).toEqual([]);
    const after = await getThread(api, thread.id);
    expect(after.status).toBe("open");
    // What the agent had written is kept.
    expect(after.messages.at(-1)).toMatchObject({ author: { kind: "agent", name: "claude-code" }, text: "Half a sen", turnId: turn.turnId });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/cancel`))).toEqual({ status: 409, code: "no_turn_running" });

    // The session survived the cancel and takes the next message.
    await api.post(thread.id, message("Something shorter", true));
    expect(claude.sessions).toHaveLength(1);
  });

  it("stops the whole session when the CLI does not confirm a cancel", async () => {
    const { api, claude, service } = await start({ cancelConfirmMs: 30 });
    const thread = await createThread(api);
    await api.post(thread.id, message("A long job", true));
    const session = claude.session();
    session.start("resume-1");
    session.confirmsCancel = false;

    const cancelled = await api.call("POST", `/threads/${thread.id}/cancel`);
    expect(turnOf(cancelled)).toMatchObject({ status: "cancelled" });
    expect(session.closeCalls).toBe(1);
    expect(service.turns()).toEqual([]);

    await api.post(thread.id, message("Again", true));
    expect(claude.sessions).toHaveLength(2);
    expect(claude.session().options.resumeToken).toBe("resume-1");
  });

  it("waits no longer for an agent whose cancel never answers, nor for a stop that never comes back", async () => {
    const { api, claude, service } = await start({ cancelConfirmMs: 30 });
    const thread = await createThread(api);
    await api.post(thread.id, message("A long job", true));
    const session = claude.session();
    const never = new Promise<void>(() => undefined);
    session.cancelTurn = () => never;
    session.close = () => never;

    const cancelled = await api.call("POST", `/threads/${thread.id}/cancel`);
    expect(turnOf(cancelled)).toMatchObject({ status: "cancelled" });
    expect(service.turns()).toEqual([]);
    expect((await getThread(api, thread.id)).status).toBe("open");
  });

  it("records a crash in the thread and starts over without a token the CLI never took", async () => {
    const test = await start();
    const { api, claude } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    claude.session().start("resume-1");
    claude.session().reply("Fine");
    await idle(test);
    await expect.poll(() => storedToken(test, thread.id)).toBe("resume-1");
    await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, model: "other" } });

    const turn = turnOf(await api.post(thread.id, message("Two", true)));
    const resumed = claude.session();
    expect(resumed.options).toMatchObject({ resumeToken: "resume-1", model: "other" });
    resumed.crash("No conversation found with that id");
    await idle(test);

    const after = await getThread(api, thread.id);
    expect(after.status).toBe("open");
    expect(after.messages.at(-1)).toMatchObject({
      author: { kind: "agent", name: "claude-code" },
      text: "The claude-code session ended before the turn finished: No conversation found with that id",
      turnId: turn.turnId,
    });
    await expect.poll(() => storedToken(test, thread.id)).toBeNull();

    await api.post(thread.id, message("Three", true));
    expect(claude.sessions).toHaveLength(3);
    expect(claude.session().options.resumeToken).toBeNull();
  });

  it("records a turn the agent reports as failed, and one that could not be started", async () => {
    const test = await start();
    const { api, claude, codex, events, service } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const session = claude.session();
    session.emit({ type: "turn.completed", turnId: session.turnId, status: "failed", usage: null, error: "Rate limited" });
    await idle(test);
    expect((await getThread(api, thread.id)).messages.at(-1)?.text).toBe("The turn failed: Rate limited");
    expect(events.at(-1)).toMatchObject({ type: "turn.updated", turn: { status: "failed" } });

    codex.startError = new Error("spawn codex ENOENT");
    const other = await createThread(api, CODEX);
    const posted = await api.post(other.id, message("Go", true));
    expect(posted.status).toBe(201);
    expect(turnOf(posted)).toMatchObject({ status: "failed" });
    expect(posted.body.thread).toMatchObject({ status: "open" });
    expect(threadSchema.parse(posted.body.thread).messages.at(-1)?.text).toBe("The agent could not be started: spawn codex ENOENT");
    expect(service.turns()).toEqual([]);

    codex.startError = null;
    await api.post(other.id, message("Again", true));
    codex.session().reply("ok");
    await idle(test);
    codex.session().sendError = new Error("The CLI closed its input");
    const failed = await api.post(other.id, message("Once more", true));
    expect(turnOf(failed)).toMatchObject({ status: "failed" });
    expect(threadSchema.parse(failed.body.thread).messages.at(-1)?.text).toBe("The agent could not be started: The CLI closed its input");
  });

  it("refuses to start an agent that is missing, too old or signed out", async () => {
    const { api, codex } = await start({ sessionIdleMs: 10 * 60_000 });
    const thread = await createThread(api, CODEX);
    const probe = { installed: true, version: "1.2.3", meetsVersionFloor: true, signedIn: true, account: null, error: null };
    for (const found of [
      { ...probe, installed: false, version: null, meetsVersionFloor: false, signedIn: null, error: "codex was not found" },
      { ...probe, version: "0.1.0", meetsVersionFloor: false },
      { ...probe, signedIn: false },
    ]) {
      codex.probe = found;
      await api.call("GET", "/agent-homes?refresh=1");
      expect(errorOf(await api.post(thread.id, message("Go", true)))).toEqual({ status: 409, code: "agent_unavailable" });
    }
    expect(codex.sessions).toEqual([]);
    expect((await getThread(api, thread.id)).messages).toEqual([]);

    // Whether the CLI is signed in cannot always be told; then the turn is tried.
    codex.probe = { ...probe, signedIn: null };
    await api.call("GET", "/agent-homes?refresh=1");
    expect((await api.post(thread.id, message("Go", true))).status).toBe(201);
  });

  it("truncates an agent message that is longer than a thread can hold", async () => {
    const test = await start();
    const { api, claude, errors } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("Write a lot", true));
    claude.session().reply("x".repeat(30_000));
    await idle(test);
    const text = (await getThread(api, thread.id)).messages.at(-1)?.text ?? "";
    expect(text).toHaveLength(20_000);
    expect(text.endsWith("…")).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe("changing the agent", () => {
  async function answered(test: Started, agent: AgentChoice, token: string): Promise<Thread> {
    const thread = await createThread(test.api, agent);
    await test.api.post(thread.id, message("One", true));
    const session = (agent.agent === "codex" ? test.codex : test.claude).session();
    session.start(token);
    session.reply("Fine");
    await idle(test);
    await expect.poll(() => storedToken(test, thread.id)).toBe(token);
    return thread;
  }

  it("resumes a Claude Code conversation in a new session after a model or preset change", async () => {
    const test = await start();
    const thread = await answered(test, CLAUDE, "resume-1");
    const changed = await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, permission: "read-only" } });
    expect(changed.body.thread).toMatchObject({ agent: { ...CLAUDE, permission: "read-only" } });
    expect(test.claude.sessions[0]?.closeCalls).toBe(1);
    expect(await storedToken(test, thread.id)).toBe("resume-1");
    expect((await test.api.call("GET", "/defaults")).body).toEqual({ schemaVersion: 1, defaults: { agent: { ...CLAUDE, permission: "read-only" } } });

    await test.api.post(thread.id, message("Two", true));
    expect(test.claude.sessions).toHaveLength(2);
    expect(test.claude.session().options).toMatchObject({ permission: "read-only", resumeToken: "resume-1" });
  });

  it("starts a new Codex conversation after a preset change, and resumes after a model change", async () => {
    const test = await start();
    const thread = await answered(test, CODEX, "resume-codex");
    await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CODEX, model: "other" } });
    expect(test.codex.sessions[0]?.closeCalls).toBe(1);
    expect(await storedToken(test, thread.id)).toBe("resume-codex");

    // A resumed Codex conversation would keep the sandbox it began with.
    await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CODEX, model: "other", permission: "read-only" } });
    expect(await storedToken(test, thread.id)).toBeNull();
  });

  it("starts a new conversation with another agent or another home", async () => {
    const test = await start({ mcpServers: () => ({ product: { command: "product" } }) });
    const home = await temporaryDirectory("agent-home");
    const added = (await test.api.call("POST", "/agent-homes", { agent: "claude-code", label: "Work", directory: home })).body.home as { id: string };

    const thread = await answered(test, CLAUDE, "resume-1");
    await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, homeId: added.id } });
    expect(await storedToken(test, thread.id)).toBeNull();
    await test.api.post(thread.id, message("Two", true));
    expect(test.claude.session().options).toMatchObject({ home, resumeToken: null, mcpServers: { product: { command: "product" } } });
    test.claude.session().start("resume-2");
    test.claude.session().reply("Fine");
    await idle(test);
    await expect.poll(() => storedToken(test, thread.id)).toBe("resume-2");

    // The bare choice is read as well as `{ agent }`.
    await test.api.call("POST", `/threads/${thread.id}/agent`, CODEX);
    expect(await storedToken(test, thread.id)).toBeNull();
    await test.api.post(thread.id, message("Three", true));
    expect(test.codex.session().options).toMatchObject({ home: null, resumeToken: null });
    // Codex reads its MCP servers from its home, so none are passed.
    expect(test.codex.session().options.mcpServers).toBeUndefined();
  });

  it("reads a default home's id as no home, and keeps the session when nothing changes", async () => {
    const test = await start();
    const thread = await answered(test, CLAUDE, "resume-1");
    await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, homeId: "default-claude-code" } });
    await test.api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, homeId: "default-claude-code" } });
    expect(test.claude.sessions[0]?.closeCalls).toBe(0);
    expect(await storedToken(test, thread.id)).toBe("resume-1");
    await test.api.post(thread.id, message("Two", true));
    expect(test.claude.sessions).toHaveLength(1);
    expect(test.claude.session().options.home).toBeNull();
  });

  it("starts a new conversation when the folder of a thread's agent home changes, and refuses that during a turn", async () => {
    const test = await start();
    const { api, claude } = test;
    const [work, other] = [await temporaryDirectory("work"), await temporaryDirectory("other")];
    const { id: homeId } = (await api.call("POST", "/agent-homes", { agent: "claude-code", label: "Work", directory: work })).body.home as { id: string };
    const thread = await answered(test, { ...CLAUDE, homeId }, "resume-1");
    expect(claude.session().options.home).toBe(work);
    await api.post(thread.id, message("Two", true));
    expect(errorOf(await api.call("POST", `/agent-homes/${homeId}`, { directory: other }))).toEqual({ status: 409, code: "turn_running" });
    claude.session().reply("Fine");
    await idle(test);

    expect((await api.call("POST", `/agent-homes/${homeId}`, { label: "Same account" })).status).toBe(200);
    expect(await storedToken(test, thread.id)).toBe("resume-1");
    expect((await api.call("POST", `/agent-homes/${homeId}`, { directory: other })).status).toBe(200);
    expect(await storedToken(test, thread.id)).toBeNull();
    await api.post(thread.id, message("Three", true));
    expect(claude.session().options).toMatchObject({ home: other, resumeToken: null });
    expect(claude.session().sent[0]?.text).toContain("Earlier conversation in this thread");
  });

  it("refuses a home that is not there or belongs to the other agent", async () => {
    const { api } = await start();
    const thread = await createThread(api, null);
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, homeId: "home-none" } }))).toEqual({ status: 404, code: "home_not_found" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...CLAUDE, homeId: "default-codex" } }))).toEqual({ status: 400, code: "invalid_request" });
    expect(errorOf(await api.call("POST", "/threads", { kind: "chat", agent: { ...CODEX, homeId: "home-none" } }))).toEqual({ status: 404, code: "home_not_found" });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/agent`, { agent: { agent: "gemini" } }))).toEqual({ status: 400, code: "invalid_request" });
    const cleared = await api.call("POST", `/threads/${thread.id}/agent`, { agent: null });
    expect(cleared.body.thread).toMatchObject({ agent: null });
  });

  it("fails a turn whose agent home was removed since it was chosen", async () => {
    const { api } = await start();
    const home = await temporaryDirectory("agent-home");
    const added = (await api.call("POST", "/agent-homes", { agent: "codex", label: "Work", directory: home })).body.home as { id: string };
    const thread = await createThread(api, { ...CODEX, homeId: added.id });
    await api.call("DELETE", `/agent-homes/${added.id}`);
    expect(errorOf(await api.post(thread.id, message("Go", true)))).toEqual({ status: 409, code: "agent_unavailable" });
  });
});

describe("undo", () => {
  it("keeps pre-turn product state private and returns it only on a consuming undo", async () => {
    const undone: string[] = [];
    const test = await start({
      git: true,
      beforeSend: async () => "open",
      onTurnUndone: async (_thread, data) => { undone.push(data); },
    });
    const thread = await createThread(test.api);
    await test.api.post(thread.id, message("Edit the readme", true));
    const path = join(test.projectRoot, "README.md");
    await edit(test, test.claude.session(), path, () => writeFile(path, "changed"));
    test.claude.session().reply("Changed.");
    await idle(test);
    const finished = await getThread(test.api, thread.id);
    expect(finished.lastTurnChanged).toBe(true);
    expect(finished).not.toHaveProperty("lastTurnUndoData");
    expect((await test.service.store.get(thread.id))?.lastTurnUndoData).toBe("open");
    await writeFile(path, "later");
    const undo = () => test.api.call("POST", `/threads/${thread.id}/undo`);
    expect((await undo()).body.undone).toBe(false);
    expect(undone).toEqual([]);
    await writeFile(path, "changed");
    expect((await undo()).body.undone).toBe(true);
    expect(undone).toEqual(["open"]);
  }, GIT_TEST_TIMEOUT_MS);

  /** A Git project with three committed files, and a way to run a turn that writes files while it runs. */
  async function project() {
    const test = await start({ git: true });
    const file = (path: string) => join(test.projectRoot, path);
    await mkdir(file("src"));
    for (const name of ["changed", "removed", "other"]) await writeFile(file(`src/${name}.txt`), "before\n");
    git(test.projectRoot, "add", "src");
    git(test.projectRoot, "commit", "--quiet", "-m", "Start");
    const read = (path: string) => readFile(file(path), "utf8");
    /** Starts a turn on the thread; the agent's session is the newest one of `agent`. */
    const begin = async (thread: Thread) => turnOf(await test.api.post(thread.id, message("Change things", true)));
    const undo = (thread: Thread, confirmed?: Record<string, unknown>) => test.api.call("POST", `/threads/${thread.id}/undo`, confirmed);
    const refs = () => git(test.projectRoot, "for-each-ref", "--format=%(refname)", "refs/devroll/");
    /** Leaves a turn's checkpoint as a daemon from before the end of turns was recorded did: one record that says nothing about itself. */
    const asOlderVersion = (turnId: string) => {
      const ref = `refs/devroll/checkpoints/${turnId}`;
      const tree = git(test.projectRoot, "rev-parse", `${ref}^{tree}`).trim();
      git(test.projectRoot, "update-ref", ref, git(test.projectRoot, "commit-tree", tree, "-m", `Checkpoint before turn ${turnId}`).trim());
      git(test.projectRoot, "update-ref", "-d", `refs/devroll/checkpoints/after/${turnId}`);
    };
    return { ...test, file, read, begin, undo, refs, asOlderVersion };
  }

  it.each([false, true])("undoes an edit with a long list of converted files (user save: %s)", async (userSave) => {
    const test = await project();
    const { api, claude, file, read, begin, undo, projectRoot } = test;
    await writeFile(file(".gitattributes"), "*.txt text eol=crlf\n");
    // macOS refuses a path over 1,024 characters. The files together must list as over 1,000,000.
    const folder = Array(3).fill("a".repeat(240)).join("/");
    await mkdir(file(folder), { recursive: true });
    await Promise.all(Array.from({ length: 1_400 }, (_, i) => writeFile(file(`${folder}/${i}.txt`), "before\r\n")));
    git(projectRoot, "add", ".gitattributes", folder);
    git(projectRoot, "commit", "--quiet", "-m", "Add converted files");
    const path = file("src/changed.txt");
    await writeFile(path, "before\r\n");
    const thread = await createThread(api);
    const { turnId } = await begin(thread);
    if (userSave) await writeFile(path, "before\n");
    await edit(test, claude.session(), path, () => writeFile(path, "agent edit after the checkpoint\r\n"));
    claude.session().reply("Changed.");
    await idle(test);

    expect((await undo(thread)).body).toMatchObject({
      ambiguous: userSave ? ["src/changed.txt"] : [], undone: !userSave,
    });
    expect(await read("src/changed.txt")).toBe(userSave ? "agent edit after the checkpoint\r\n" : "before\r\n");
    if (userSave) {
      const start = git(projectRoot, "show", "-s", "--format=%B", `refs/devroll/checkpoints/${turnId}`);
      expect(JSON.parse(start.trim().split("\n").at(-1)!)).not.toHaveProperty("raw");
    }
  }, GIT_TEST_TIMEOUT_MS);

  it.each([false, true])("undoes an edit after another turn put a converted file back (user save: %s)", async (userSave) => {
    const test = await project();
    const { api, claude, codex, file, read, begin, undo } = test;
    const path = file("src/changed.txt");
    await writeFile(file(".gitattributes"), "src/changed.txt text eol=crlf\n");
    await writeFile(path, "before\r\n");
    const first = await createThread(api);
    await begin(first);
    await edit(test, claude.session(), path, () => writeFile(path, "first agent edit\r\n"));
    claude.session().reply("Changed.");
    await idle(test);

    const second = await createThread(api, CODEX);
    await begin(second);
    expect((await undo(first)).body).toMatchObject({ restored: ["src/changed.txt"], undone: true });
    if (userSave) await writeFile(path, "before\n");
    await edit(test, codex.session(), path, () => writeFile(path, "second agent edit\r\n"));
    codex.session().reply("Changed again.");
    await idle(test);

    expect((await undo(second)).body).toMatchObject({
      ambiguous: userSave ? ["src/changed.txt"] : [], undone: !userSave,
    });
    expect(await read("src/changed.txt")).toBe(userSave ? "second agent edit\r\n" : "before\r\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("puts the files back as they were before the thread's last turn", async () => {
    const test = await project();
    const { api, claude, file, read, begin, undo, refs } = test;
    const thread = await createThread(api);
    const turn = await begin(thread);
    expect(errorOf(await undo(thread))).toEqual({ status: 409, code: "turn_running" });
    await edit(test, claude.session(), "update src/changed.txt, delete src/removed.txt, add src/new/created.txt", async () => {
      await writeFile(file("src/changed.txt"), "after\n");
      await rm(file("src/removed.txt"));
      await mkdir(file("src/new"));
      await writeFile(file("src/new/created.txt"), "made by the agent\n");
    }, "file_change");
    claude.session().reply("Changed.");
    await idle(test);
    expect((await getThread(api, thread.id)).lastTurnId).toBe(turn.turnId);

    const undone = await undo(thread);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({
      restored: ["src/changed.txt", "src/new/created.txt", "src/removed.txt"], skipped: [], wholeFolder: false, undone: true,
    });
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await read("src/removed.txt")).toBe("before\n");
    await expect(stat(file("src/new"))).rejects.toMatchObject({ code: "ENOENT" });

    // The thread keeps the conversation: only the project's files went back, and a line says which.
    const after = threadSchema.parse(undone.body.thread);
    expect(after.lastTurnId).toBeNull();
    expect(after.messages.map(({ text }) => text)).toEqual(["Change things", "Changed.", "Undid 3 files."]);
    expect(after.messages.at(-1)).toMatchObject({ author: { kind: "agent", name: null }, turnId: null });
    expect(await getThread(api, thread.id)).toEqual(after);
    expect(refs()).toBe("");
    expect(errorOf(await undo(thread))).toEqual({ status: 409, code: "nothing_to_undo" });
  }, GIT_TEST_TIMEOUT_MS);

  it("undoes only its own turn while another thread works and the owner edits", async () => {
    const test = await project();
    const { api, claude, codex, file, read, begin, undo } = test;
    const first = await createThread(api);
    const second = await createThread(api, CODEX);

    await begin(first);
    await edit(test, claude.session(), "update src/changed.txt, update src/other.txt, add src/first.txt", async () => {
      await writeFile(file("src/changed.txt"), "the first thread's edit\n");
      await writeFile(file("src/other.txt"), "the first thread's edit\n");
      await writeFile(file("src/first.txt"), "made by the first thread\n");
    }, "file_change");
    claude.session().reply("Changed.");
    await idle(test);

    // Since then: the owner's own edit, and the second thread's turn, which is still running.
    await writeFile(file("src/removed.txt"), "the owner's edit\n");
    const running = await begin(second);
    await edit(test, codex.session(), "update src/other.txt, add src/second.txt", async () => {
      await writeFile(file("src/other.txt"), "the second thread's edit\n");
      await writeFile(file("src/second.txt"), "made by the second thread\n");
    }, "file_change");

    const undone = await undo(first);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ restored: ["src/changed.txt", "src/first.txt"], skipped: ["src/other.txt"], wholeFolder: false, undone: true });
    expect(threadSchema.parse(undone.body.thread).messages.at(-1)?.text).toBe("Undid 2 files. Left 1 file alone because it changed since: src/other.txt");
    expect(await read("src/changed.txt")).toBe("before\n");
    await expect(stat(file("src/first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read("src/other.txt")).toBe("the second thread's edit\n");
    expect(await read("src/second.txt")).toBe("made by the second thread\n");
    expect(await read("src/removed.txt")).toBe("the owner's edit\n");

    // What the first undo wrote during the second thread's turn is not that turn's: its own undo leaves it.
    codex.session().reply("Changed too.");
    await idle(test);
    expect((await getThread(api, second.id)).lastTurnId).toBe(running.turnId);
    expect((await undo(second)).body).toMatchObject({ restored: ["src/other.txt", "src/second.txt"], skipped: [] });
    expect(await read("src/other.txt")).toBe("the first thread's edit\n");
    expect(await read("src/changed.txt")).toBe("before\n");
    await expect(stat(file("src/first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read("src/removed.txt")).toBe("the owner's edit\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("keeps the turn undoable when every file it changed was changed again since", async () => {
    const test = await project();
    const { api, claude, file, read, begin, undo, refs } = test;
    const thread = await createThread(api);
    const turn = await begin(thread);
    await edit(test, claude.session(), file("src/changed.txt"), () => writeFile(file("src/changed.txt"), "the agent's edit\n"));
    claude.session().reply("Changed.");
    await idle(test);
    await writeFile(file("src/changed.txt"), "the owner's later edit\n");

    const kept = await undo(thread);
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ restored: [], skipped: ["src/changed.txt"], undone: false });
    const after = threadSchema.parse(kept.body.thread);
    expect(after.lastTurnId).toBe(turn.turnId);
    expect(after.messages.at(-1)?.text).toBe(
      "Nothing was undone. Left 1 file alone because it changed since: src/changed.txt. The turn can still be undone once that file is as the turn left it.",
    );
    expect(await read("src/changed.txt")).toBe("the owner's later edit\n");
    expect(refs()).toContain(turn.turnId);

    await writeFile(file("src/changed.txt"), "the agent's edit\n");
    expect((await undo(thread)).body).toMatchObject({ restored: ["src/changed.txt"], skipped: [], undone: true });
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(refs()).toBe("");
  }, GIT_TEST_TIMEOUT_MS);

  it("puts the whole folder back for a turn recorded without its end only when asked to, and only while no turn runs", async () => {
    const test = await project();
    const { api, claude, codex, file, read, begin, undo, asOlderVersion } = test;
    const thread = await createThread(api);
    const turn = await begin(thread);
    await writeFile(file("src/changed.txt"), "the agent's edit\n");
    claude.session().reply("Changed.");
    await idle(test);
    asOlderVersion(turn.turnId);
    await writeFile(file("src/other.txt"), "the owner's later edit\n");

    // An undo that was not told to takes nothing of the owner's later work away: it says what it would do.
    const asked = await undo(thread);
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ restored: [], skipped: [], wholeFolder: true, undone: false, needsConfirmation: "whole-folder" });
    expect(threadSchema.parse(asked.body.thread).lastTurnId).toBe(turn.turnId);
    expect(threadSchema.parse(asked.body.thread).messages.at(-1)?.text).toMatch(/^Nothing was undone\. .*whole project folder.*confirmed/);
    expect(await read("src/other.txt")).toBe("the owner's later edit\n");
    expect(await read("src/changed.txt")).toBe("the agent's edit\n");

    const other = await createThread(api, CODEX);
    await begin(other);
    expect(errorOf(await undo(thread, { wholeFolder: true }))).toEqual({ status: 409, code: "turn_running" });
    codex.session().reply("Done.");
    await idle(test);

    const undone = await undo(thread, { wholeFolder: true });
    expect(undone.body).toMatchObject({ restored: ["src/changed.txt", "src/other.txt"], skipped: [], wholeFolder: true, undone: true });
    expect(undone.body.needsConfirmation).toBeUndefined();
    expect(threadSchema.parse(undone.body.thread).messages.at(-1)?.text).toMatch(/^Undid 2 files\. .*whole project folder/);
    expect(await read("src/other.txt")).toBe("before\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("undoes nothing from a checkpoint that lost its record of the turn's end, and stops offering it", async () => {
    const test = await project();
    const { api, claude, file, read, begin, undo, refs, projectRoot, events } = test;
    const thread = await createThread(api);
    const turn = await begin(thread);
    await writeFile(file("src/changed.txt"), "the agent's edit\n");
    claude.session().reply("Changed.");
    await idle(test);
    // What a deletion that stopped half-way used to leave: it once read as a checkpoint of the whole folder.
    git(projectRoot, "update-ref", "-d", `refs/devroll/checkpoints/after/${turn.turnId}`);
    await writeFile(file("src/other.txt"), "the owner's later edit\n");

    expect(errorOf(await undo(thread, { wholeFolder: true }))).toEqual({ status: 409, code: "nothing_to_undo" });
    expect(await read("src/other.txt")).toBe("the owner's later edit\n");
    expect(await read("src/changed.txt")).toBe("the agent's edit\n");
    expect((await getThread(api, thread.id)).lastTurnId).toBeNull();
    expect(events.at(-1)).toMatchObject({ type: "thread.updated", thread: { id: thread.id, lastTurnId: null } });
    expect(refs()).toBe("");
  }, GIT_TEST_TIMEOUT_MS);

  it("leaves a file another thread's turn changed meanwhile alone, until the caller says it is this turn's", async () => {
    const test = await project();
    const { api, claude, codex, service, file, read, begin, undo, refs } = test;
    const first = await createThread(api);
    const second = await createThread(api, CODEX);

    // The second thread's turn starts and ends while the first one's runs, and edits a file the first never touches.
    const turn = await begin(first);
    await begin(second);
    await writeFile(file("src/other.txt"), "the second thread's edit\n");
    codex.session().reply("Changed.");
    await expect.poll(() => service.turns().map(({ turnId }) => turnId), { timeout: 20_000 }).toEqual([turn.turnId]);
    await edit(test, claude.session(), file("src/changed.txt"), () => writeFile(file("src/changed.txt"), "the first thread's edit\n"));
    claude.session().reply("Changed.");
    await idle(test);

    const undone = await undo(first);
    expect(undone.body).toMatchObject({ restored: ["src/changed.txt"], skipped: [], ambiguous: ["src/other.txt"], wholeFolder: false, undone: false });
    expect(threadSchema.parse(undone.body.thread).messages.at(-1)?.text).toBe(
      "Undid 1 file. Left 1 file alone because the agent's own edits do not explain everything that changed in it while it worked: src/other.txt. To put it back as well, undo again and confirm that file.",
    );
    expect(await read("src/changed.txt")).toBe("before\n");
    expect(await read("src/other.txt")).toBe("the second thread's edit\n");
    expect(threadSchema.parse(undone.body.thread).lastTurnId).toBe(turn.turnId);

    const other = await undo(first, { ambiguous: ["src/seen.txt"] });
    expect(other.body).toMatchObject({ restored: [], ambiguous: ["src/other.txt"], undone: false });
    const confirmed = await undo(first, { ambiguous: ["src/other.txt"] });
    expect(confirmed.body).toMatchObject({ restored: ["src/other.txt"], skipped: [], ambiguous: [], undone: true });
    expect(await read("src/other.txt")).toBe("before\n");
    expect(refs()).not.toContain(turn.turnId);
  }, GIT_TEST_TIMEOUT_MS);

  describe("and the user's own change in a file the agent edits", () => {
    const BEFORE = "one\ntwo\n";
    /** A turn in which the agent edits src/changed.txt; the user's own changes come where `own` says. */
    async function turnWith(own: { before?: string; early?: string; between?: string; late?: string; after?: string }) {
      const test = await project();
      const path = test.file("src/changed.txt");
      const save = async (text: string | undefined) => { if (text !== undefined) await writeFile(path, text); };
      await save(own.before ?? BEFORE);
      const thread = await createThread(test.api);
      await test.begin(thread);
      await save(own.early);
      const add = (line: string) => edit(test, test.claude.session(), path, async () => writeFile(path, `${await test.read("src/changed.txt")}${line}\n`));
      await add("agent 1");
      await save(own.between);
      await add("agent 2");
      await save(own.late);
      test.claude.session().reply("Changed.");
      await idle(test);
      await save(own.after);
      return { ...test, thread, now: () => test.read("src/changed.txt") };
    }

    it("puts the file back as it was before the turn, the user's earlier change included", async () => {
      const { undo, thread, now } = await turnWith({ before: "the user's\n" });
      expect((await undo(thread)).body).toMatchObject({ restored: ["src/changed.txt"], ambiguous: [], undone: true });
      expect(await now()).toBe("the user's\n");
    }, GIT_TEST_TIMEOUT_MS);

    it.each([
      ["before the agent's first edit", { early: "the user's\n" }],
      ["between two edits of the agent", { between: "the user's\n" }],
      ["after the agent's last edit", { late: "the user's\n" }],
    ])("asks when it came during the turn, %s", async (_when, own) => {
      const { undo, thread, now } = await turnWith(own);
      const left = await now();
      const asked = await undo(thread);
      expect(asked.body).toMatchObject({ restored: [], skipped: [], ambiguous: ["src/changed.txt"], undone: false });
      expect(await now()).toBe(left);
      expect(left).toContain("the user's");
      expect((await undo(thread, { ambiguous: true })).body).toMatchObject({ restored: ["src/changed.txt"], undone: true });
      expect(await now()).toBe(BEFORE);
    }, GIT_TEST_TIMEOUT_MS);

    it("leaves the file alone when it came after the turn", async () => {
      const { undo, thread, now } = await turnWith({ after: "the user's\n" });
      expect((await undo(thread)).body).toMatchObject({ restored: [], skipped: ["src/changed.txt"], undone: false });
      expect(await now()).toBe("the user's\n");
    }, GIT_TEST_TIMEOUT_MS);

    const conversions = [
      {
        name: "CRLF line endings",
        configure: async (test: Awaited<ReturnType<typeof project>>) => {
          await writeFile(test.file(".gitattributes"), "src/changed.txt text eol=crlf\n");
        },
        newline: "\r\n",
        save: (text: string) => text.replaceAll("\r\n", "\n"),
      },
      {
        name: "a clean filter",
        configure: async (test: Awaited<ReturnType<typeof project>>) => {
          git(test.projectRoot, "config", "filter.test-clean.clean", "sed '/^personal:/d'");
          git(test.projectRoot, "config", "filter.test-clean.smudge", "cat");
          git(test.projectRoot, "config", "filter.test-clean.required", "true");
          await writeFile(test.file(".gitattributes"), "src/changed.txt filter=test-clean\n");
        },
        newline: "\n",
        save: (text: string) => `${text}personal: keep this\n`,
      },
    ];

    describe.each(conversions)("with $name", ({ configure, newline, save }) => {
      it.each(["early", "between", "late", "no user save"])("undo after %s", async (when) => {
        const test = await project();
        await configure(test);
        const path = test.file("src/changed.txt");
        const read = () => test.read("src/changed.txt");
        const before = `before${newline}`;
        await writeFile(path, before);
        const thread = await createThread(test.api);
        await test.begin(thread);
        const saveIf = async (moment: string) => {
          if (when === moment) await writeFile(path, save(await read()));
        };
        const add = (line: string) => edit(test, test.claude.session(), path, async () => writeFile(path, `${await read()}${line}${newline}`));
        await saveIf("early");
        await add("agent edit one");
        await saveIf("between");
        await add("agent edit two");
        await saveIf("late");
        test.claude.session().reply("Changed.");
        await idle(test);
        const left = await read();

        if (when === "no user save") {
          expect((await test.undo(thread)).body).toMatchObject({ restored: ["src/changed.txt"], ambiguous: [], undone: true });
          expect(await read()).toBe(before);
        } else {
          expect((await test.undo(thread)).body).toMatchObject({ restored: [], skipped: [], ambiguous: ["src/changed.txt"], undone: false });
          expect(await read()).toBe(left);
        }
      }, GIT_TEST_TIMEOUT_MS);
    });

    it("asks after an unreported formatter and a save during the first reported edit", async () => {
      const test = await project();
      const { api, claude, file, read, begin, undo, projectRoot } = test;
      const path = "src/changed.txt";
      const before = "before\r\n";
      await writeFile(file(".gitattributes"), `${path} text eol=crlf\n`);
      await writeFile(file(path), before);
      git(projectRoot, "add", ".gitattributes", path);
      git(projectRoot, "commit", "--quiet", "-m", "Add a file with CRLF");
      const blob = git(projectRoot, "rev-parse", `HEAD:${path}`);
      const hash = () => git(projectRoot, "hash-object", `--path=${path}`, path);

      const thread = await createThread(api);
      await begin(thread);
      await writeFile(file(path), before.replaceAll("\r\n", "\n"));
      expect(hash()).toBe(blob);
      await edit(test, claude.session(), file(path), async () => {
        await writeFile(file(path), "the owner's save\n");
        expect(hash()).not.toBe(blob);
        await writeFile(file(path), `${await read(path)}agent edit\n`);
      });
      claude.session().reply("Changed.");
      await idle(test);

      const result = await undo(thread);
      expect.soft(result.body).toMatchObject({ restored: [], ambiguous: [path], undone: false });
      expect(await read(path)).toBe("the owner's save\nagent edit\n");
    }, GIT_TEST_TIMEOUT_MS);

    it("asks after the user saves the Git spelling of a file with a same-length clean filter", async () => {
      const test = await project();
      const { api, claude, file, read, begin, undo, projectRoot } = test;
      const path = "src/changed.txt";
      git(projectRoot, "config", "filter.test-case.clean", "sed 's/^personal:/PERSONAL:/'");
      git(projectRoot, "config", "filter.test-case.smudge", "sed 's/^PERSONAL:/personal:/'");
      git(projectRoot, "config", "filter.test-case.required", "true");
      await writeFile(file(".gitattributes"), `${path} filter=test-case\n`);
      await writeFile(file(path), "personal: draft\n");
      git(projectRoot, "add", ".gitattributes", path);
      git(projectRoot, "commit", "--quiet", "-m", "Add case filter");
      expect(git(projectRoot, "show", `HEAD:${path}`)).toBe("PERSONAL: draft\n");
      expect(await read(path)).toBe("personal: draft\n");

      const thread = await createThread(api);
      await begin(thread);
      await writeFile(file(path), "PERSONAL: draft\n");
      await edit(test, claude.session(), file(path), async () => writeFile(file(path), `${await read(path)}agent edit\n`));
      claude.session().reply("Changed.");
      await idle(test);

      const asked = await undo(thread);
      expect.soft(asked.body).toMatchObject({ restored: [], skipped: [], ambiguous: [path], undone: false });
      expect.soft(threadSchema.parse(asked.body.thread).messages.at(-1)?.text).toContain("undo again and confirm that file");
      expect(await read(path)).toBe("PERSONAL: draft\nagent edit\n");
    }, GIT_TEST_TIMEOUT_MS);

    it("keeps a save during an edit when Git missed the same-length starting bytes", async () => {
      const test = await project();
      const { api, claude, file, read, begin, undo, projectRoot } = test;
      const path = "src/changed.txt";
      const past = 1_700_000_000;
      git(projectRoot, "config", "core.trustctime", "false");
      await writeFile(file(path), "alpha\n");
      await utimes(file(path), past, past);
      git(projectRoot, "add", path);
      git(projectRoot, "commit", "--quiet", "-m", "Record the original bytes");
      await writeFile(file(path), "bravo\n");
      await utimes(file(path), past, past);
      expect(git(projectRoot, "status", "--short", "--", path)).toBe("");
      expect(git(projectRoot, "check-attr", "filter", "working-tree-encoding", "ident", "--", path).trim().split("\n")).toEqual(
        ["filter", "working-tree-encoding", "ident"].map((attr) => `${path}: ${attr}: unspecified`),
      );

      const thread = await createThread(api);
      const { turnId } = await begin(thread);
      expect(git(projectRoot, "show", `refs/devroll/checkpoints/${turnId}:${path}`)).toBe("alpha\n");
      await writeFile(file(path), "alpha\n");
      await edit(test, claude.session(), file(path), async () => {
        await writeFile(file(path), "charl\n");
        await writeFile(file(path), `${await read(path)}agent edit\n`);
      });
      claude.session().reply("Changed.");
      await idle(test);

      const result = await undo(thread);
      expect.soft(result.body).toMatchObject({ restored: [], skipped: [], ambiguous: [path], undone: false });
      expect(await read(path)).toBe("charl\nagent edit\n");
    }, GIT_TEST_TIMEOUT_MS);

    it.each(["--assume-unchanged", "--skip-worktree"])("keeps a save in a file marked %s", async (flag) => {
      const test = await project();
      const { api, claude, file, read, begin, undo, projectRoot } = test;
      const path = "src/changed.txt";
      await writeFile(file(path), "alpha\n");
      git(projectRoot, "add", path);
      git(projectRoot, "commit", "--quiet", "-m", "Add hidden file");
      git(projectRoot, "update-index", flag, path);
      await writeFile(file(path), "bravo\n");
      const thread = await createThread(api);
      await begin(thread);
      await writeFile(file(path), "charl\n");
      await edit(test, claude.session(), file(path), async () => writeFile(file(path), `${await read(path)}agent edit\n`));
      claude.session().reply("Changed.");
      await idle(test);
      await undo(thread);
      expect(await read(path)).toBe("charl\nagent edit\n");
    }, GIT_TEST_TIMEOUT_MS);

    it("asks when it came while the agent's request waited for an answer", async () => {
      const test = await project();
      const path = test.file("src/changed.txt");
      const thread = await createThread(test.api);
      const turn = await test.begin(thread);
      const session = test.claude.session();
      const tool = { turnId: session.turnId, toolCallId: "tool-waits" };
      session.emit(
        { type: "tool.started", ...tool, name: "Edit", summary: path },
        { type: "approval.requested", turnId: session.turnId, approvalId: "approval-1", toolName: "Edit", summary: path, input: { file_path: path } },
      );
      await expect.poll(() => test.service.turns()[0]?.approval?.approvalId, { timeout: 20_000 }).toBe("approval-1");
      await writeFile(path, "the user's\n");
      expect((await test.api.call("POST", `/threads/${thread.id}/approvals/approval-1`, { behavior: "allow" })).status).toBe(200);
      await writeFile(path, "the user's\nagent\n");
      session.emit({ type: "tool.completed", ...tool, ok: true, summary: "" });
      session.reply("Changed.");
      await idle(test);
      expect((await getThread(test.api, thread.id)).lastTurnId).toBe(turn.turnId);
      expect((await test.undo(thread)).body).toMatchObject({ restored: [], ambiguous: ["src/changed.txt"], undone: false });
      expect(await test.read("src/changed.txt")).toBe("the user's\nagent\n");
    }, GIT_TEST_TIMEOUT_MS);
  });

  it("asks when the user's change came between the starts of two edits of one file", async () => {
    const test = await project();
    const path = test.file("src/changed.txt");
    const thread = await createThread(test.api);
    await test.begin(thread);
    const session = test.claude.session();
    const started = async (toolCallId: string) => {
      session.emit({ type: "tool.started", turnId: session.turnId, toolCallId, name: "Edit", summary: path });
      await expect.poll(() => test.service.turns()[0]?.tools.map((tool) => tool.toolCallId), { timeout: 20_000 }).toContain(toolCallId);
    };
    await started("tool-first");
    await writeFile(path, "the user's\n");
    await started("tool-second");
    session.emit({ type: "tool.completed", turnId: session.turnId, toolCallId: "tool-first", ok: false, summary: "" });
    await writeFile(path, "the user's\nagent\n");
    session.emit({ type: "tool.completed", turnId: session.turnId, toolCallId: "tool-second", ok: true, summary: "" });
    session.reply("Changed.");
    await idle(test);
    expect((await test.undo(thread)).body).toMatchObject({ restored: [], ambiguous: ["src/changed.txt"], undone: false });
    expect(await test.read("src/changed.txt")).toBe("the user's\nagent\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("asks about a file no tool of the agent reported, made or changed while it worked", async () => {
    const test = await project();
    const { claude, file, read, begin, undo } = test;
    const thread = await createThread(test.api);
    await begin(thread);
    await writeFile(file("src/mine.txt"), "the user's\n");
    await edit(test, claude.session(), "sed -i s/a/b/ src/other.txt", () => writeFile(file("src/other.txt"), "a command's\n"), "Bash");
    await edit(test, claude.session(), file("src/changed.txt"), () => writeFile(file("src/changed.txt"), "after\n"));
    claude.session().reply("Changed.");
    await idle(test);
    expect((await undo(thread)).body).toMatchObject({ restored: ["src/changed.txt"], skipped: [], ambiguous: ["src/mine.txt", "src/other.txt"], undone: false });
    expect(await read("src/mine.txt")).toBe("the user's\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("undoes the turn the caller names, not one that ended on the thread since", async () => {
    const test = await project();
    const { api, claude, file, read, begin, undo } = test;
    const thread = await createThread(api);
    const first = await begin(thread);
    await writeFile(file("src/changed.txt"), "the first turn's edit\n");
    claude.session().reply("Changed.");
    await idle(test);
    // Another tab runs a second turn while the first tab still asks "Undo the last turn?".
    const second = await begin(thread);
    await edit(test, claude.session(), file("src/other.txt"), () => writeFile(file("src/other.txt"), "the second turn's edit\n"));
    claude.session().reply("Changed again.");
    await idle(test);

    const stale = await undo(thread, { turnId: first.turnId });
    expect(errorOf(stale)).toEqual({ status: 409, code: "nothing_to_undo" });
    expect(await read("src/other.txt")).toBe("the second turn's edit\n");
    expect((await getThread(api, thread.id)).lastTurnId).toBe(second.turnId);
    expect(errorOf(await undo(thread, { turnId: "not an id" }))).toEqual({ status: 400, code: "invalid_request" });

    expect((await undo(thread, { turnId: second.turnId })).body).toMatchObject({ restored: ["src/other.txt"], undone: true });
    expect(await read("src/other.txt")).toBe("before\n");
    expect(await read("src/changed.txt")).toBe("the first turn's edit\n");
  }, GIT_TEST_TIMEOUT_MS);

  it("has nothing to undo before a turn, or in a project that is not a Git repository", async () => {
    const test = await start();
    const { api, claude } = test;
    const thread = await createThread(api);
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/undo`))).toEqual({ status: 409, code: "nothing_to_undo" });
    await api.post(thread.id, message("Change things", true));
    claude.session().reply("Changed.");
    await idle(test);
    expect((await getThread(api, thread.id)).lastTurnId).toBeNull();
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/undo`))).toEqual({ status: 409, code: "nothing_to_undo" });
    expect(errorOf(await api.call("POST", "/threads/thread-none/undo"))).toEqual({ status: 404, code: "thread_not_found" });
  }, GIT_TEST_TIMEOUT_MS);
});

describe("claims", () => {
  it("gives a thread to one external agent at a time, until the lease runs out", async () => {
    const { api, advance } = await start();
    const thread = await createThread(api, null);
    const claimed = await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect(claimed.body.thread).toMatchObject({ claim: { by: "agent-a" } });
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-b", ttlSeconds: 60 }))).toEqual({ status: 409, code: "thread_claimed" });
    // The holder may renew.
    expect((await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-a", ttlSeconds: 120 })).status).toBe(200);

    advance(121_000);
    expect((await getThread(api, thread.id)).claim).toBeNull();
    const taken = await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-b", ttlSeconds: 60 });
    expect(taken.body.thread).toMatchObject({ claim: { by: "agent-b" } });
  });

  it("releases a lease for its holder or for the owner, not for another agent", async () => {
    const { api } = await start();
    const thread = await createThread(api, null);
    await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect(errorOf(await api.call("DELETE", `/threads/${thread.id}/claim?by=agent-b`))).toEqual({ status: 409, code: "thread_claimed" });
    expect((await api.call("DELETE", `/threads/${thread.id}/claim?by=agent-a`)).body.thread).toMatchObject({ claim: null });
    await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect((await api.call("DELETE", `/threads/${thread.id}/claim`)).body.thread).toMatchObject({ claim: null });
  });
});

describe("waitForThread", () => {
  it("resolves with a thread whose newest message is a user's and waits for an agent", async () => {
    const { api, service } = await start();
    expect(await service.waitForThread({}, 20)).toBeNull();
    const thread = await createThread(api, null);
    expect(await service.waitForThread({}, 20)).toBeNull();

    const waiting = service.waitForThread({}, 5000);
    await api.post(thread.id, message("Please look", false));
    expect(await waiting).toMatchObject({ id: thread.id, messages: [{ text: "Please look" }] });
    // Already waiting: no new event is needed.
    expect((await service.waitForThread({ threadId: thread.id, kind: "chat" }, 1000))?.id).toBe(thread.id);
    expect(await service.waitForThread({ kind: "comment" }, 20)).toBeNull();
    expect(await service.waitForThread({ threadId: "thread-other" }, 20)).toBeNull();
    expect(await service.waitForThread({ after: "2030-01-01T00:00:00.000Z" }, 20)).toBeNull();
  });

  it("passes over a thread that is claimed, answered, not open or being worked on by the built-in agent", async () => {
    const { api, service } = await start();
    const thread = await createThread(api, CLAUDE);
    await api.post(thread.id, message("Please look", false));

    await api.call("POST", `/threads/${thread.id}/claim`, { by: "agent-a", ttlSeconds: 60 });
    expect(await service.waitForThread({}, 20)).toBeNull();
    const released = service.waitForThread({}, 5000);
    await api.call("DELETE", `/threads/${thread.id}/claim`);
    expect((await released)?.id).toBe(thread.id);

    await api.post(thread.id, message("On it", false, { author: { kind: "agent", name: "agent-a" } }));
    expect(await service.waitForThread({}, 20)).toBeNull();

    await api.post(thread.id, message("And this", false));
    await api.call("POST", `/threads/${thread.id}/status`, { status: "archived" });
    expect(await service.waitForThread({}, 20)).toBeNull();
    await api.call("POST", `/threads/${thread.id}/status`, { status: "open" });

    await api.post(thread.id, message("Built-in, please", true));
    expect(await service.waitForThread({}, 20)).toBeNull();
  });

  it("gives up when aborted or when the service closes", async () => {
    const { service } = await start();
    const abort = new AbortController();
    const aborted = service.waitForThread({}, 5000, abort.signal);
    abort.abort();
    expect(await aborted).toBeNull();
    expect(await service.waitForThread({}, 5000, abort.signal)).toBeNull();

    const open = service.waitForThread({}, 5000);
    await service.close();
    expect(await open).toBeNull();
    expect(await service.waitForThread({}, 5000)).toBeNull();
  });
});

describe("agent homes and defaults", () => {
  it("lists, adds, changes and removes homes, telling clients each time", async () => {
    const { api, claude, codex, events, homesFile } = await start({ isMcpRegistered: async () => false });
    const directory = await temporaryDirectory("agent-home");
    const listed = (await api.call("GET", "/agent-homes")).body.homes as Array<Record<string, unknown>>;
    expect(listed.map(({ id, installed, mcpRegistered }) => ({ id, installed, mcpRegistered }))).toEqual([
      { id: "default-claude-code", installed: true, mcpRegistered: true },
      { id: "default-codex", installed: true, mcpRegistered: false },
    ]);

    const added = await api.call("POST", "/agent-homes", { agent: "codex", label: "Work", directory });
    expect(added.status).toBe(201);
    const home = added.body.home as { id: string };
    expect(home).toMatchObject({ agent: "codex", label: "Work", directory, installed: true, account: "owner@example.invalid" });
    expect(errorOf(await api.call("POST", "/agent-homes", { agent: "codex", label: "Bad", directory: "relative" }))).toEqual({ status: 400, code: "invalid_home" });
    expect(errorOf(await api.call("POST", "/agent-homes", { agent: "codex", label: "", directory }))).toEqual({ status: 400, code: "invalid_request" });

    expect((await api.call("POST", `/agent-homes/${home.id}`, { label: "Personal" })).body.home).toMatchObject({ id: home.id, label: "Personal", directory });
    expect(errorOf(await api.call("POST", "/agent-homes/home-none", { label: "x" }))).toEqual({ status: 404, code: "home_not_found" });
    expect(errorOf(await api.call("DELETE", "/agent-homes/default-codex"))).toEqual({ status: 400, code: "invalid_request" });
    expect((await api.call("DELETE", `/agent-homes/${home.id}`)).body).toEqual({ schemaVersion: 1, homeId: home.id });
    expect(JSON.parse(await readFile(homesFile, "utf8"))).toEqual({ schemaVersion: 1, homes: [] });
    expect(events.map(({ type }) => type)).toEqual(["agent-homes.updated", "agent-homes.updated", "agent-homes.updated"]);

    // One probe per home until a refresh is asked for.
    await api.call("GET", "/agent-homes");
    expect(claude.probed).toHaveLength(1);
    await api.call("GET", "/agent-homes?refresh=1");
    expect(claude.probed).toHaveLength(2);
    expect(codex.probed.filter((probed) => probed === null)).toHaveLength(2);
  });

  it("registers the product's MCP server in a home when asked", async () => {
    const registered = new Set<string>();
    const { api, events } = await start({
      isMcpRegistered: async (home) => registered.has(home.id),
      registerMcpInHome: async (home) => {
        if (home.agent !== "codex") throw new Error("Only Codex homes take a registration");
        registered.add(home.id);
      },
    });
    expect(((await api.call("GET", "/agent-homes")).body.homes as Array<{ mcpRegistered: boolean }>)[1]?.mcpRegistered).toBe(false);
    const done = await api.call("POST", "/agent-homes/default-codex/register-mcp");
    expect(done.body.home).toMatchObject({ id: "default-codex", mcpRegistered: true });
    expect(events.at(-1)).toEqual({ type: "agent-homes.updated" });
    expect(errorOf(await api.call("POST", "/agent-homes/default-claude-code/register-mcp"))).toEqual({ status: 409, code: "agent_unavailable" });
    expect(errorOf(await api.call("POST", "/agent-homes/home-none/register-mcp"))).toEqual({ status: 404, code: "home_not_found" });

    const without = await start();
    expect(errorOf(await without.api.call("POST", "/agent-homes/default-codex/register-mcp"))).toEqual({ status: 400, code: "invalid_request" });
  });

  it("remembers the project's last agent choice", async () => {
    const { api, dataDirectory } = await start();
    expect((await api.call("GET", "/defaults")).body).toEqual({ schemaVersion: 1, defaults: { agent: null } });
    await createThread(api, CODEX);
    expect((await api.call("GET", "/defaults")).body).toEqual({ schemaVersion: 1, defaults: { agent: CODEX } });
    expect(JSON.parse(await readFile(join(dataDirectory, "defaults.json"), "utf8"))).toEqual({ schemaVersion: 1, agent: CODEX });

    const set = await api.call("POST", "/defaults", { agent: CLAUDE });
    expect(set.body).toEqual({ schemaVersion: 1, defaults: { agent: CLAUDE } });
    expect(errorOf(await api.call("POST", "/defaults", { agent: { ...CLAUDE, homeId: "home-none" } }))).toEqual({ status: 404, code: "home_not_found" });
    expect(errorOf(await api.call("POST", "/defaults", {}))).toEqual({ status: 400, code: "invalid_request" });
    await writeFile(join(dataDirectory, "defaults.json"), "{ damaged");
    expect((await api.call("GET", "/defaults")).body).toEqual({ schemaVersion: 1, defaults: { agent: null } });
  });
});

describe("agents that are not built in", () => {
  const LINE: AgentChoice = { agent: "line-agent", homeId: null, model: null, permission: "edit" };

  it("describes every agent the daemon runs, and gives each a default home", async () => {
    const { api } = await start({ moreAgents: { "line-agent": lineAgent() } });
    const answer = (await api.call("GET", "/agent-homes")).body as { homes: unknown[]; agents: unknown[] };
    const agents = answer.agents.map((agent) => agentDescriptionSchema.parse(agent));
    expect(agents.map(({ kind, displayName, mcp }) => [kind, displayName, mcp])).toEqual([["claude-code", "Claude Code", "session"], ["codex", "Codex", "home"], ["line-agent", "Line Agent", "session"]]);
    expect(agents[2]).toMatchObject({ home: { variable: "LINEAGENT_HOME" }, commands: { signIn: "lineagent login" }, models: [{ id: "line-large", label: "Large" }, { id: "line-small", label: "Small" }], mark: LINE_AGENT_DESCRIPTION.mark });
    expect(JSON.stringify(agents)).not.toContain("executable");
    const homes = answer.homes.map((home) => agentHomeStatusSchema.parse(home));
    expect(homes.map(({ id, agent, label, sessionKeeps }) => [id, agent, label, sessionKeeps])).toEqual([
      ["default-claude-code", "claude-code", "Claude Code default", { model: true, permission: true }],
      ["default-codex", "codex", "Codex default", { model: true, permission: false }],
      ["default-line-agent", "line-agent", "Line Agent default", { model: false, permission: true }],
    ]);
  });

  it("runs a turn on one, in a home added for it, and follows what it says a change of model does", async () => {
    const line = lineAgent();
    const test = await start({ moreAgents: { "line-agent": line }, mcpServers: () => ({ product: { command: "product" } }) });
    const { api } = test;
    const home = await temporaryDirectory("agent-home");
    const added = (await api.call("POST", "/agent-homes", { agent: "line-agent", label: "Work", directory: home })).body.home as { id: string };
    const thread = await createThread(api, { ...LINE, homeId: added.id });

    expect((await api.post(thread.id, message("One", true))).status).toBe(201);
    expect(line.session().options).toMatchObject({ home, resumeToken: null, mcpServers: { product: { command: "product" } } });
    line.session().start("resume-1");
    line.session().reply("Fine");
    await idle(test);
    const answered = await getThread(api, thread.id);
    expect(answered.messages.map(({ author, text }) => [author.kind, text])).toEqual([["user", "One"], ["agent", "Fine"]]);
    await expect.poll(() => storedToken(test, thread.id)).toBe("resume-1");

    // Its description says a session does not survive a change of model, so the next turn starts over.
    await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...LINE, homeId: added.id, model: "line-small" } });
    expect(await storedToken(test, thread.id)).toBeNull();
    expect((await getThread(api, thread.id)).markers?.at(-1)?.text).toBe("Model changed to line-small. This starts a new session. Earlier messages are passed along as text.");
    await api.call("POST", `/threads/${thread.id}/agent`, { agent: { ...LINE, homeId: added.id, model: "line-small", permission: "read-only" } });
    await api.post(thread.id, message("Two", true));
    expect(line.session().options).toMatchObject({ model: "line-small", resumeToken: null });
  });

  it("keeps a thread of an agent whose adapter is gone, and says why it cannot run", async () => {
    const first = await start({ moreAgents: { "line-agent": lineAgent() } });
    const thread = await createThread(first.api, LINE);
    await first.api.post(thread.id, message("One", false));
    const kept = await first.service.store.get(thread.id);
    if (!kept) throw new Error("expected the stored thread");

    const second = await start();
    await second.service.store.create(kept);
    expect((await getThread(second.api, thread.id)).agent).toEqual(LINE);
    const refused = await second.api.post(thread.id, message("Two", true));
    expect(errorOf(refused)).toEqual({ status: 409, code: "agent_unavailable" });
    expect((refused.body.error as { message: string }).message).toBe("No adapter for line-agent is loaded in this daemon. Add it to the adapters file and restart the daemon, or choose another agent");
    expect(errorOf(await second.api.call("POST", "/agent-homes", { agent: "line-agent", label: "Work", directory: await temporaryDirectory("agent-home") }))).toEqual({ status: 400, code: "invalid_request" });
    expect(errorOf(await second.api.call("POST", "/agent-homes", { agent: "Not A Kind", label: "Work", directory: "/fake" }))).toEqual({ status: 400, code: "invalid_request" });
    // The thread moves to an agent the daemon does run.
    expect((await second.api.call("POST", `/threads/${thread.id}/agent`, { agent: CLAUDE })).status).toBe(200);
  });

  it("runs an agent only with a permission it offers", async () => {
    const reader = fakeAgent("line-agent", { sessionMcpServers: true }, { description: { ...LINE_AGENT_DESCRIPTION, permissions: ["read-only"] }, versionFloor: "1.2.0" });
    const test = await start({ moreAgents: { "line-agent": reader } });
    const { api } = test;
    const READ: AgentChoice = { ...LINE, permission: "read-only" };
    const refusal = { status: 400, code: "invalid_request" };

    // Neither a new thread, a thread's agent nor the defaults take a permission the agent does not offer.
    const refused = await api.call("POST", "/threads", { kind: "chat", agent: LINE });
    expect(errorOf(refused)).toEqual(refusal);
    expect((refused.body.error as { message: string }).message).toBe("Line Agent does not offer the edit permission. It offers read-only");
    const thread = await createThread(api, READ);
    expect(errorOf(await api.call("POST", `/threads/${thread.id}/agent`, { agent: LINE }))).toEqual(refusal);
    expect(errorOf(await api.call("POST", "/defaults", { agent: LINE }))).toEqual(refusal);
    expect((await api.call("POST", "/defaults", { agent: READ })).status).toBe(200);

    // A thread stored with it, from before the agent said what it offers, starts no turn.
    await test.service.store.update(thread.id, (current) => ({ ...current, agent: LINE }));
    const unstarted = await api.post(thread.id, message("One", true));
    expect(errorOf(unstarted)).toEqual({ status: 409, code: "agent_unavailable" });
    expect(reader.sessions).toEqual([]);
    expect((await api.call("POST", `/threads/${thread.id}/agent`, { agent: READ })).status).toBe(200);
    expect((await api.post(thread.id, message("Two", true))).status).toBe(201);
    expect(reader.session().options).toMatchObject({ permission: "read-only" });
    // The agents every daemon has offer both.
    expect((await createThread(api, { ...CODEX, permission: "read-only" })).agent?.permission).toBe("read-only");
  });
});

describe("closing", () => {
  it("stops every session and ends the turns that were running", async () => {
    const { api, claude, service } = await start();
    const thread = await createThread(api);
    await api.post(thread.id, message("A long job", true));
    await service.close();
    expect(claude.session().closeCalls).toBe(1);
    expect(service.turns()).toEqual([]);
    expect((await service.store.get(thread.id))?.status).toBe("open");
    await service.close();
  });

  it("closes although a session never stops, and records its turn as cancelled", async () => {
    const { api, claude, service } = await start({ cancelConfirmMs: 30 });
    const thread = await createThread(api);
    await api.post(thread.id, message("A long job", true));
    claude.session().close = () => new Promise<void>(() => undefined);
    await service.close();
    expect(service.turns()).toEqual([]);
    expect(await service.store.get(thread.id)).toMatchObject({ status: "open", activeTurnId: null });
  });
});

describe("a daemon that stopped in the middle of a turn", () => {
  it("leaves the turn's id with the thread, and the next daemon settles it before anything else", async () => {
    const first = await start({ git: true });
    const { api, claude, projectRoot, dataDirectory } = first;
    const refs = () => git(projectRoot, "for-each-ref", "--format=%(refname)", "refs/devroll/");
    const thread = await createThread(api);
    const done = turnOf(await api.post(thread.id, message("One", true)));
    await writeFile(join(projectRoot, "one.txt"), "made by the first turn\n");
    claude.session().reply("Done.");
    await idle(first);
    expect(await first.service.store.get(thread.id)).toMatchObject({ status: "open", lastTurnId: done.turnId, activeTurnId: null });

    const cut = turnOf(await api.post(thread.id, message("Two", true)));
    await writeFile(join(projectRoot, "two.txt"), "made by the second turn\n");
    // Which turn runs is on disk only: clients have the live turn for that.
    expect(await first.service.store.get(thread.id)).toMatchObject({ status: "working", lastTurnId: done.turnId, activeTurnId: cut.turnId });
    expect(await getThread(api, thread.id)).not.toHaveProperty("activeTurnId");
    expect(await first.service.interrupted()).toEqual([]);
    expect(refs()).toContain(cut.turnId);

    // That daemon is gone without a word. The next one finds the thread at work, an undo on offer for the turn
    // before, and a checkpoint that will never get its end.
    const next = await start({ projectRoot, dataDirectory, idGenerator: countingIds("next") });
    expect(await next.service.interrupted()).toEqual([{ threadId: thread.id, turnId: cut.turnId }]);
    const settled = await next.service.store.get(thread.id);
    expect(settled).toMatchObject({ status: "open", lastTurnId: null, activeTurnId: null });
    expect(settled?.messages.at(-1)).toMatchObject({ author: { kind: "agent", name: null }, turnId: null });
    expect(settled?.messages.at(-1)?.text).toMatch(/cut short.*cannot be undone/);
    expect(next.events).toMatchObject([{ type: "thread.updated", thread: { id: thread.id, status: "open", lastTurnId: null } }]);
    expect(next.service.turns()).toEqual([]);
    expect(refs()).toBe("");
    expect(await readFile(join(projectRoot, "two.txt"), "utf8")).toBe("made by the second turn\n");
    expect(errorOf(await next.api.call("POST", `/threads/${thread.id}/undo`))).toEqual({ status: 409, code: "nothing_to_undo" });

    // The thread takes the next message as any other.
    expect((await next.api.post(thread.id, message("Three", true))).status).toBe(201);
    expect(await next.service.store.get(thread.id)).toMatchObject({ status: "working" });
  }, GIT_TEST_TIMEOUT_MS);
});

describe("session visibility", () => {
  const agentOf = (test: Started, agent: AgentChoice) => (agent.agent === "codex" ? test.codex : test.claude);
  const stored = async (test: Started, threadId: string) => threadSchema.parse(await test.service.store.get(threadId));
  const markersOf = (thread: Thread) => (thread.markers ?? []).map(({ kind, text, afterMessageId }) => ({ kind, text, afterMessageId }));
  const usage = (inputTokens: number, outputTokens: number, more: { cachedInputTokens?: number; costUsd?: number } = {}) => ({ inputTokens, outputTokens, ...more });

  /** Sends a message and has the agent answer it, reporting `used`. */
  async function exchange(test: Started, thread: Thread, agent: AgentChoice, text: string, used: ReturnType<typeof usage> | null = null): Promise<void> {
    await test.api.post(thread.id, message(text, true));
    const session = agentOf(test, agent).session();
    const turnId = session.turnId;
    session.emit(
      { type: "message.completed", turnId, messageId: `${turnId}-message`, text: `Answer to ${text}`, final: true },
      { type: "turn.completed", turnId, status: "completed", usage: used, error: null },
    );
    await idle(test);
  }

  it("leaves a line in the thread where the agent's CLI compacted its context, once", async () => {
    const test = await start();
    const { api, claude, events } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const session = claude.session();
    session.start();
    session.emit(
      { type: "notice", turnId: session.turnId, level: "info", text: "Compacting" },
      { type: "notice", turnId: session.turnId, level: "info", text: "Context compacted" },
      { type: "notice", turnId: session.turnId, level: "info", text: "Context compacted" },
    );
    session.reply("Fine");
    await idle(test);

    const after = await getThread(api, thread.id);
    expect(markersOf(after)).toEqual([{ kind: "compacted", text: "Context compacted", afterMessageId: after.messages[0]?.id }]);
    expect(after.markers?.[0]?.createdAt).toMatch(/^2026-03-01T10:00:/);
    const published = events.flatMap((event) => (event.type === "thread.updated" ? [event.thread.markers?.length ?? 0] : []));
    expect(published).toContain(1);
    expect(Math.max(...published)).toBe(1);
    // A line is not a message: an external agent still sees whose turn it is from the newest message.
    expect(after.messages.map(({ author }) => author.kind)).toEqual(["user", "agent"]);
  });

  it("marks a compaction the CLI reports as an event, with the conversation's new size", async () => {
    const test = await start();
    const { api, claude } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("One", true));
    const session = claude.session();
    session.start();
    // Read as a newer @devroll/harness reports them; one from before has neither the sizes nor the event.
    const sized = { inputTokens: 4, outputTokens: 181, cachedInputTokens: 151_996, contextTokens: 152_000, contextWindow: 200_000 };
    session.emit(
      { type: "message.completed", turnId: session.turnId, messageId: "message-1", text: "Fine", final: true },
      { type: "turn.completed", turnId: session.turnId, status: "completed", usage: sized, error: null },
    );
    await idle(test);
    expect((await getThread(api, thread.id)).session).toMatchObject({ turns: 1, contextTokens: 152_000, contextWindow: 200_000 });

    // Between turns, as a CLI that compacts on its own does.
    const compacted = { type: "context.compacted", turnId: null, trigger: "auto", preTokens: 152_000, postTokens: 9_000 };
    session.emit(compacted as unknown as AgentEvent, compacted as unknown as AgentEvent);
    await expect.poll(async () => (await getThread(api, thread.id)).markers?.length ?? 0).toBe(1);
    const after = await getThread(api, thread.id);
    expect(markersOf(after)).toEqual([{ kind: "compacted", text: "Context compacted", afterMessageId: after.messages.at(-1)?.id }]);
    expect(after.session).toMatchObject({ turns: 1, contextTokens: 9_000, contextWindow: 200_000 });

    // A turn that reports no size leaves none: the old one would be wrong.
    await exchange(test, thread, CLAUDE, "Two", usage(4, 2));
    expect((await getThread(api, thread.id)).session).toMatchObject({ turns: 2, contextTokens: null, contextWindow: null });
    expect((await getThread(api, thread.id)).markers).toHaveLength(1);
  });

  it("adds up what Claude Code's turns used, with the model the session named", async () => {
    const test = await start();
    const { api, claude, events } = test;
    const thread = await createThread(api);
    expect(thread.session ?? null).toBeNull();

    await api.post(thread.id, message("One", true));
    const session = claude.session();
    session.emit({ type: "session.started", sessionId: session.id, resumeToken: "resume-1", model: "fake-model-1", cliVersion: "1.0.0" });
    session.emit({ type: "turn.completed", turnId: session.turnId, status: "completed", usage: usage(4, 181, { cachedInputTokens: 36_182, costUsd: 0.002 }), error: null });
    await idle(test);
    expect((await getThread(api, thread.id)).session).toMatchObject({
      model: "fake-model-1", turns: 1,
      lastTurn: { inputTokens: 36_186, cachedInputTokens: 36_182, outputTokens: 181, costUsd: 0.002 },
      total: { inputTokens: 36_186, cachedInputTokens: 36_182, outputTokens: 181, costUsd: 0.002 },
    });

    // A turn the owner stopped still counts what it used; the cost Claude Code reports adds up while its process lives.
    await api.post(thread.id, message("Two", true));
    session.emit({ type: "turn.completed", turnId: session.turnId, status: "cancelled", usage: usage(2, 3, { cachedInputTokens: 22_438, costUsd: 0.0025 }), error: null });
    await idle(test);
    const second = (await getThread(api, thread.id)).session;
    expect(second).toMatchObject({ turns: 2, lastTurn: { inputTokens: 22_440, outputTokens: 3 }, total: { inputTokens: 58_626, cachedInputTokens: 58_620, outputTokens: 184 } });
    expect(second?.lastTurn?.costUsd).toBeCloseTo(0.0005, 10);
    expect(second?.total.costUsd).toBeCloseTo(0.0025, 10);

    // A failed turn that reports nothing leaves the totals alone and no figures for "the last turn".
    await api.post(thread.id, message("Three", true));
    session.emit({ type: "turn.completed", turnId: session.turnId, status: "failed", usage: null, error: "Rate limited" });
    await idle(test);
    const third = (await getThread(api, thread.id)).session;
    expect(third).toMatchObject({ model: "fake-model-1", turns: 2, lastTurn: null, total: { inputTokens: 58_626, outputTokens: 184 } });
    expect(events.flatMap((event) => (event.type === "thread.updated" ? [event.thread.session?.turns ?? 0] : [])).at(-1)).toBe(2);
  });

  it("takes each Codex turn out of the conversation's running totals, which never leave the daemon", async () => {
    const test = await start();
    const thread = await createThread(test.api, CODEX);
    await exchange(test, thread, CODEX, "One", usage(90_269, 242, { cachedInputTokens: 70_510 }));
    await exchange(test, thread, CODEX, "Two", usage(185_082, 680, { cachedInputTokens: 164_415 }));
    const answer = await test.api.call("GET", `/threads/${thread.id}`);
    expect(answer.body.thread).not.toHaveProperty("usageBaseline");
    expect(threadSchema.parse(answer.body.thread).session).toMatchObject({
      model: null, turns: 2,
      lastTurn: { inputTokens: 94_813, cachedInputTokens: 93_905, outputTokens: 438, costUsd: null },
      total: { inputTokens: 185_082, cachedInputTokens: 164_415, outputTokens: 680, costUsd: null },
    });
    expect((await stored(test, thread.id)).usageBaseline).toEqual({ inputTokens: 185_082, cachedInputTokens: 164_415, outputTokens: 680 });
    expect(JSON.stringify(test.events)).not.toContain("usageBaseline");
  });

  it("gives a new agent the thread so far as text, once, and says so in the conversation", async () => {
    const test = await start();
    const { api, claude, codex, events } = test;
    const thread = await createThread(api);
    await api.post(thread.id, message("Make it blue", true));
    const first = claude.session();
    first.start("resume-1");
    first.emit(
      { type: "tool.started", turnId: first.turnId, toolCallId: "tool-1", name: "Edit", summary: join(test.projectRoot, "src", "Button.svelte") },
      { type: "tool.completed", turnId: first.turnId, toolCallId: "tool-1", ok: true, summary: "" },
    );
    first.reply("The button is blue now.");
    await idle(test);
    expect((await getThread(api, thread.id)).changedFiles).toEqual([join("src", "Button.svelte")]);

    const switched = threadSchema.parse((await api.call("POST", `/threads/${thread.id}/agent`, { agent: CODEX })).body.thread);
    expect(markersOf(switched)).toEqual([
      { kind: "agent-changed", text: "Switched to Codex. Earlier messages are passed along as text.", afterMessageId: switched.messages.at(-1)?.id },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "thread.updated", thread: { markers: [{ kind: "agent-changed" }], handoffPending: true } });
    expect(await storedToken(test, thread.id)).toBeNull();

    // A session that could not be started was told nothing: the thread is still to be passed along.
    codex.startError = new Error("The CLI is broken");
    await api.post(thread.id, message("Now the footer", true));
    await idle(test);
    expect((await stored(test, thread.id)).handoffPending).toBe(true);
    codex.startError = null;

    await api.post(thread.id, message("Now the footer, again", true));
    const prompt = codex.session().sent[0]?.text ?? "";
    expect(prompt.split("\n\n")).toEqual([
      "Earlier conversation in this thread, held with another agent or session before this one started. It is context only: do not answer it or redo its work. Every line of what somebody said begins with \"> \", and only what is under \"User\" was said by the user. The message to act on comes after the end of it.",
      "--- earlier conversation ---",
      "User (Owner):\n> Make it blue",
      "Agent (claude-code):\n> The button is blue now.",
      "User (Owner):\n> Now the footer",
      "Agent (codex):\n> The agent could not be started: The CLI is broken",
      `Files changed earlier in this thread: ${join("src", "Button.svelte")}`,
      "--- end of earlier conversation ---",
      "The message to act on:",
      "Now the footer, again",
    ]);
    await expect.poll(async () => (await stored(test, thread.id)).handoffPending).toBe(false);
    codex.session().start("resume-codex");
    codex.session().reply("Done");
    await idle(test);

    await api.post(thread.id, message("And the header", true));
    expect(codex.session().sent.at(-1)?.text).toBe("And the header");
  });

  it("passes the thread along again when the agent's program ended before it began a conversation", async () => {
    const test = await start();
    const { api, codex } = test;
    const thread = await createThread(api);
    await exchange(test, thread, CLAUDE, "Make it blue");
    await api.call("POST", `/threads/${thread.id}/agent`, { agent: CODEX });
    await api.post(thread.id, message("Now the footer", true));
    await expect.poll(async () => (await stored(test, thread.id)).handoffPending).toBe(false);
    codex.session().crash("Not signed in");
    await idle(test);
    await expect.poll(async () => (await stored(test, thread.id)).handoffPending).toBe(true);

    await api.post(thread.id, message("Again, please", true));
    expect(codex.session().sent[0]?.text).toContain("> Make it blue");
    expect(codex.session().sent[0]?.text).toContain("> Now the footer");
  });

  it("passes the thread along again when a turn failed or was stopped before the agent began a conversation", async () => {
    const test = await start();
    const { api, codex } = test;
    const thread = await createThread(api);
    await exchange(test, thread, CLAUDE, "Make it blue");
    await api.call("POST", `/threads/${thread.id}/agent`, { agent: CODEX });
    await api.post(thread.id, message("Now the footer", true));
    codex.session().emit({ type: "turn.completed", turnId: codex.session().turnId, status: "failed", usage: null, error: "Not signed in" });
    await idle(test);
    await expect.poll(async () => (await stored(test, thread.id)).handoffPending).toBe(true);

    await api.post(thread.id, message("Again, please", true));
    expect(codex.session().sent.at(-1)?.text).toContain("> Make it blue");
    await api.call("POST", `/threads/${thread.id}/cancel`);
    await idle(test);
    await api.post(thread.id, message("Once more", true));
    expect(codex.session().sent.at(-1)?.text).toContain("> Make it blue");
    codex.session().start("resume-codex");
    codex.session().emit({ type: "turn.completed", turnId: codex.session().turnId, status: "failed", usage: null, error: "Too busy" });
    await idle(test);
    // This one had begun, so the conversation goes on where it was.
    await api.post(thread.id, message("And the header", true));
    expect(codex.session().sent.at(-1)?.text).toBe("And the header");
  });

  it("says in the conversation what a change of model, permission or home did", async () => {
    const test = await start();
    const { api } = test;
    const home = await temporaryDirectory("agent-home");
    const added = (await api.call("POST", "/agent-homes", { agent: "claude-code", label: "Work", directory: home })).body.home as { id: string };
    const change = async (thread: Thread, agent: AgentChoice) => threadSchema.parse((await api.call("POST", `/threads/${thread.id}/agent`, { agent })).body.thread);

    // Before the first message there is no conversation to draw a line in, and nothing to pass along.
    const fresh = await change(await createThread(api), CODEX);
    expect(fresh.markers ?? []).toEqual([]);
    expect(fresh.handoffPending ?? false).toBe(false);

    const thread = await createThread(api);
    await exchange(test, thread, CLAUDE, "One");
    await change(thread, { ...CLAUDE, model: "opus" });
    await change(thread, { ...CLAUDE, model: "opus", permission: "read-only" });
    await change(thread, { ...CLAUDE, model: null, permission: "edit" });
    const kept = await change(thread, { ...CLAUDE, homeId: "default-claude-code" });
    expect(kept.handoffPending ?? false).toBe(false);
    const moved = await change(thread, { ...CLAUDE, homeId: added.id });
    expect(moved.handoffPending).toBe(true);
    expect(markersOf(moved).map(({ text }) => text)).toEqual([
      "Model changed to opus.",
      "Now read-only.",
      "Model changed to the agent's default. Now allowed to edit.",
      "Switched to Claude Code · Work. Earlier messages are passed along as text.",
    ]);
    expect(new Set(markersOf(moved).map(({ afterMessageId }) => afterMessageId))).toEqual(new Set([moved.messages.at(-1)?.id]));

    const codexThread = await createThread(api, CODEX);
    await exchange(test, codexThread, CODEX, "One");
    const readOnly = await change(codexThread, { ...CODEX, permission: "read-only" });
    expect(markersOf(readOnly).map(({ text }) => text)).toEqual(["Now read-only. This starts a new session. Earlier messages are passed along as text."]);
    expect(readOnly.handoffPending).toBe(true);
  });

  it("tells clients which changes each agent's conversation survives", async () => {
    const { api } = await start();
    const homes = (await api.call("GET", "/agent-homes")).body.homes as Array<{ agent: string; sessionKeeps?: unknown }>;
    expect(homes.map(({ agent, sessionKeeps }) => [agent, sessionKeeps])).toEqual([
      ["claude-code", { model: true, permission: true }],
      ["codex", { model: true, permission: false }],
    ]);
  });
});
