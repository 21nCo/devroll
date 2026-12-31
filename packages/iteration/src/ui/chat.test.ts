// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIterationClient } from "../client/index.js";
import { CONTEXT, errorResponse, fakeDaemon, fakeHome, fakeMessage, fakeThread, fakeTurn, NOW } from "../client/test-helpers.js";
import type { AgentChoice } from "../protocol.js";
import { activityText } from "./chat.js";
import { ICONS } from "./icons.js";
import { enter, has, loadedClient, mount, part, parts, recordEvents } from "./test-dom.js";

const AGENT: AgentChoice = { agent: "claude-code", homeId: null, model: null, permission: "edit" };
const ATTACHMENT = { id: "att-0001", kind: "screenshot" as const, mediaType: "image/png" as const, byteLength: 10, sha256: "a".repeat(64) };
const AGENT_MESSAGE = fakeMessage({ id: "msg-0002", author: { kind: "agent", name: "Claude Code" }, text: "Done.", turnId: "turn-0001" });
const NOW_LATER = "2026-01-05T10:09:00.000Z";
const delta = (text: string) => ({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text });

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function openChat(thread = fakeThread({ agent: AGENT }), handler?: Parameters<typeof loadedClient>[1]) {
  const loaded = await loadedClient({ threads: [thread], homes: [fakeHome()], defaults: { agent: AGENT } }, handler);
  const chat = mount("devroll-chat", loaded.client);
  chat.threadId = thread.id;
  return { ...loaded, chat, text: part<HTMLTextAreaElement>(chat, "text") };
}

const pressEnter = (field: HTMLElement, shiftKey = false, more: KeyboardEventInit = {}): boolean =>
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true, ...more }));

describe("Designplane agent routing", () => {
  it("keeps Space on the recipient button for native keyboard activation", async () => {
    const { client } = await loadedClient({});
    const chat = mount("devroll-chat", client);
    chat.agentRouting = true;
    const outside = part<HTMLButtonElement>(chat, "recipient-outside");
    const pan = vi.fn((event: KeyboardEvent) => event.preventDefault());
    window.addEventListener("keydown", pan);
    try {
      const space = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true, composed: true });
      expect(outside.dispatchEvent(space)).toBe(true);
      expect(pan).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", pan);
    }
  });

  it("saves a new chat's choice, shows presence, and locks its side after the first send", async () => {
    const created = fakeThread({ recipient: "outside" });
    const { daemon, client } = await loadedClient({}, ({ path }) => {
      if (path === "/defaults") return { defaults: { agent: null, recipient: "outside" } };
      return { thread: created };
    });
    const post = vi.spyOn(client, "postMessage");
    const chat = mount("devroll-chat", client);
    const text = part<HTMLTextAreaElement>(chat, "text");
    const outside = part<HTMLButtonElement>(chat, "recipient-outside");
    const builtIn = part<HTMLButtonElement>(chat, "recipient-built-in");

    expect(part(chat, "recipients").hidden).toBe(true);
    chat.agentRouting = true;
    expect(part(chat, "recipients").getAttribute("aria-label")).toBe("Who answers");
    expect(builtIn.getAttribute("aria-pressed")).toBe("true");
    expect(part(chat, "outside-presence").textContent).toBe("Away");
    daemon.emit({ type: "outside-agents.updated", agents: [{ name: "Design agent", lastSeenAt: NOW_LATER }] });
    expect(outside.textContent).toBe("Design agentListening");

    outside.click();
    expect(daemon.calls[0]?.json).toEqual({ recipient: "outside" });
    await vi.waitFor(() => expect(outside.getAttribute("aria-disabled")).toBe("false"));
    expect(outside.getAttribute("aria-pressed")).toBe("true");
    enter(text, "Update this");
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false);
    pressEnter(text);
    await vi.waitFor(() => expect(text.value).toBe(""));
    expect(daemon.calls[1]?.json).toEqual({ kind: "chat", anchor: null, agent: null, recipient: "outside" });
    expect(post).toHaveBeenCalledExactlyOnceWith(created.id, { text: "Update this", context: null, runAgent: false, screenshots: [] });

    daemon.emit({ type: "defaults.updated", defaults: { agent: null, recipient: "built-in" } });
    expect(part(chat, "recipients").getAttribute("aria-label")).toBe("Design agent answers this thread");
    expect([builtIn.disabled, outside.disabled, outside.getAttribute("aria-pressed")]).toEqual([true, true, "true"]);
    expect(outside.querySelector<HTMLElement>(".recipient-lock")?.hidden).toBe(false);
  });

  it("assigns the implicit built-in default to a new thread and runs it", async () => {
    const created = fakeThread({ agent: AGENT, recipient: "built-in" });
    const { daemon, client } = await loadedClient({ homes: [fakeHome()] }, () => ({ thread: created }));
    const post = vi.spyOn(client, "postMessage");
    const chat = mount("devroll-chat", client);
    chat.agentRouting = true;
    const text = part<HTMLTextAreaElement>(chat, "text");
    enter(text, "Update this");
    pressEnter(text);
    await vi.waitFor(() => expect(text.value).toBe(""));
    expect(daemon.calls[0]?.json).toEqual({ kind: "chat", anchor: null, agent: AGENT, recipient: "built-in" });
    expect(post).toHaveBeenCalledExactlyOnceWith(created.id, { text: "Update this", context: null, runAgent: true, screenshots: [] });
  });

  it.each(["built-in", "outside"] as const)("reopens an archived %s thread before sending to its side", async (recipient) => {
    const thread = fakeThread({ agent: AGENT, recipient, status: "archived" });
    const { chat, daemon, client, text } = await openChat(thread, () => ({ thread: { ...thread, status: "open" } }));
    const post = vi.spyOn(client, "postMessage");
    chat.agentRouting = true;
    daemon.emit({ type: "defaults.updated", defaults: { agent: AGENT, recipient: recipient === "outside" ? "built-in" : "outside" } });
    enter(text, "Resume here");
    part(chat, "send").click();
    await vi.waitFor(() => expect(text.value).toBe(""));
    expect(daemon.lines()).toEqual(["POST /threads/thread-0001/status", "POST /threads/thread-0001/messages"]);
    expect(daemon.calls[0]?.json).toEqual({ status: "open", author: "user" });
    expect(post).toHaveBeenCalledExactlyOnceWith(thread.id, { text: "Resume here", context: null, runAgent: recipient === "built-in", screenshots: [] });
  });

  it("tells the user when an outside agent is away, late, or working", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date(NOW));
      const thread = fakeThread({ recipient: "outside", messages: [fakeMessage({ readAt: null })] });
      const { chat, daemon } = await openChat(thread);
      chat.agentRouting = true;
      const status = part(chat, "route-status");
      const runInstead = part(chat, "run-instead");
      expect(status.textContent).toBe("Kept until Outside agent listens");
      expect(runInstead.hidden).toBe(false);

      daemon.emit({ type: "outside-agents.updated", agents: [{ name: "Design agent", lastSeenAt: NOW }] });
      expect(status.textContent).toBe("Sent to Design agent");
      expect(runInstead.hidden).toBe(true);
      vi.advanceTimersByTime(29_999);
      expect(runInstead.hidden).toBe(true);
      vi.advanceTimersByTime(1);
      expect(status.textContent).toBe("Design agent has not started yet");
      expect(runInstead.hidden).toBe(false);

      daemon.emit({ type: "thread.updated", thread: { ...thread, claim: { by: "Claude Code", expiresAt: NOW_LATER } } });
      expect(status.textContent).toBe("Claude Code is working on this");
      expect(runInstead.hidden).toBe(true);
      daemon.emit({ type: "thread.updated", thread: { ...thread, status: "working" } });
      expect(status.textContent).toBe("Design agent is working on this");
      expect(runInstead.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the built-in agent only after the user chooses to move the thread", async () => {
    const thread = fakeThread({ recipient: "outside", messages: [fakeMessage({ readAt: null })] });
    const moved = { ...thread, agent: AGENT, recipient: "built-in", status: "working" };
    const { chat, client, daemon, text } = await openChat(thread, ({ path }) => ({
      thread: path.endsWith("/agent") ? { ...thread, agent: AGENT } : moved,
    }));
    const post = vi.spyOn(client, "postMessage");
    chat.agentRouting = true;
    enter(text, "Unsent draft");
    expect(daemon.lines()).toEqual([]);

    part(chat, "run-instead").click();
    await vi.waitFor(() => expect(part(chat, "run-instead").hidden).toBe(true));
    expect(daemon.lines()).toEqual(["POST /threads/thread-0001/agent", "POST /threads/thread-0001/messages"]);
    expect(post).toHaveBeenCalledExactlyOnceWith(thread.id, { text: "Please take this one.", context: null, runAgent: true, moveTo: "built-in" });
    expect(part(chat, "recipient-built-in").getAttribute("aria-pressed")).toBe("true");
    expect(text.value).toBe("Unsent draft");
  });

  it("shows a refused move and leaves the thread on its current side", async () => {
    const thread = fakeThread({ agent: AGENT, recipient: "outside", messages: [fakeMessage({ readAt: null })] });
    const { chat } = await openChat(thread, () => errorResponse(409, "thread_claimed", "Design agent is working on this"));
    chat.agentRouting = true;
    part(chat, "run-instead").click();
    await vi.waitFor(() => expect(part(chat, "error").textContent).toBe("Design agent is working on this"));
    expect(part(chat, "recipient-outside").getAttribute("aria-pressed")).toBe("true");
  });

  it("updates a retained message's time and ticks when an outside agent reads it", async () => {
    const message = fakeMessage({ readAt: null });
    const thread = fakeThread({ recipient: "outside", messages: [message] });
    const { chat, daemon } = await openChat(thread);
    expect(has(chat, "receipt")).toBe(false);
    chat.agentRouting = true;
    const article = parts(chat, "[data-message-id]")[0];
    const receipt = part(chat, "receipt");
    expect(article?.querySelector(".body")?.contains(receipt)).toBe(true);
    expect(receipt.querySelector("time")?.getAttribute("datetime")).toBe(message.createdAt);
    expect(receipt.querySelector("path")?.getAttribute("d")).toBe(ICONS.check);
    expect(receipt.querySelector(".sr-only")?.textContent).toBe("Sent");

    daemon.emit({ type: "thread.updated", thread: { ...thread, messages: [{ ...message, readAt: NOW_LATER }] } });
    expect(parts(chat, "[data-message-id]")[0]).toBe(article);
    expect(part(chat, "receipt")).toBe(receipt);
    expect(receipt.hasAttribute("data-read")).toBe(true);
    expect(receipt.querySelector("path")?.getAttribute("d")).toBe(ICONS.ticks);
    expect(receipt.querySelector(".sr-only")?.textContent).toMatch(/^Read at /);
  });

  it("infers old receipts from an agent reply or a running turn and skips daemon lines", async () => {
    const old = fakeMessage();
    const waiting = fakeMessage({ id: "msg-0003", readAt: null });
    const note = fakeMessage({ id: "msg-0004", author: { kind: "agent", name: null } });
    const thread = fakeThread({ recipient: "built-in", messages: [old, waiting, note] });
    const { chat, daemon } = await openChat(thread);
    chat.agentRouting = true;
    const ticks = () => parts(chat, '[data-role="receipt"]').map((mark) => mark.hasAttribute("data-read"));
    expect(ticks()).toEqual([false, false]);
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ startedAt: NOW_LATER }) });
    expect(ticks()).toEqual([true, false]);
    daemon.emit({ type: "thread.updated", thread: { ...thread, messages: [...thread.messages, AGENT_MESSAGE] } });
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "completed" }) });
    expect(ticks()).toEqual([true, false]);
  });

  it("marks the side that wrote each reply across a move", async () => {
    const outside = fakeMessage({ id: "msg-0005", author: { kind: "agent", name: "Design agent" } });
    const note = fakeMessage({ id: "msg-0006", author: { kind: "agent", name: null } });
    const { chat } = await openChat(fakeThread({ recipient: "built-in", agent: AGENT, messages: [outside, note, AGENT_MESSAGE] }));
    expect(has(chat, "agent-badge")).toBe(false);
    chat.agentRouting = true;
    const badges = parts(chat, '[data-message-id] [data-role="agent-badge"]');
    expect(badges.map((badge) => [badge.dataset.side, badge.querySelector("path")?.getAttribute("d")]))
      .toEqual([["outside", ICONS.terminal], ["built-in", ICONS.robot]]);
    expect(badges[0]?.textContent).toBe("Design agent");
    expect(badges[1]?.textContent).toContain("Claude Code");
  });
});

function option(host: HTMLElement, role: string, value: string): HTMLButtonElement {
  const found = parts(host, `[data-role="${role}"]`).find((node) => node.dataset.value === value);
  if (!found) throw new Error(`No ${role} ${value}`);
  return found as HTMLButtonElement;
}

describe("<devroll-chat>", () => {
  it("shares a picker choice immediately between new chats and keeps an existing thread's own agent", async () => {
    const home = fakeHome({ id: "home-work", directory: "/fake/work", label: "Work" });
    const thread = fakeThread({ kind: "comment", agent: AGENT });
    const { client, daemon } = await loadedClient({ threads: [thread], homes: [fakeHome(), home], defaults: { agent: AGENT } },
      ({ path, json }) => path === "/defaults" ? { defaults: json } : { thread: { ...thread, agent: { ...AGENT, homeId: home.id } } });
    const comment = mount("devroll-chat", client);
    const general = mount("devroll-chat", client);
    const picker = (chat: typeof comment) => chat.shadowRoot!.querySelector("devroll-agent-picker")!;
    option(picker(comment), "home-option", "claude-code|home-work").click();
    expect(picker(general).value?.homeId).toBe(home.id);
    expect(daemon.calls[0]).toMatchObject({ path: "/defaults", json: { agent: { ...AGENT, homeId: home.id } } });
    comment.threadId = thread.id;
    expect(picker(comment).value).toEqual(AGENT);
    option(picker(general), "home-option", "claude-code|").click();
    option(picker(comment), "home-option", "claude-code|home-work").click();
    expect(picker(general).value?.homeId).toBe(home.id);
    await vi.waitFor(() => expect(picker(comment).value?.homeId).toBe(home.id));
    expect(picker(general).value?.homeId).toBe(home.id);
    expect(daemon.lines()).toEqual(["POST /defaults", "POST /defaults", "POST /threads/thread-0001/agent"]);
  });

  it("keeps the served agent name and home when a draft becomes a message with a raw agent id", async () => {
    const home = fakeHome({ id: "home-work", directory: "/fake/work", label: "Work" });
    const thread = fakeThread({ agent: { ...AGENT, homeId: home.id } });
    const { client, daemon } = await loadedClient({ threads: [thread], homes: [home], agents: [{
      kind: AGENT.agent, displayName: "Served name", shortName: "Agent", home: null, mark: null, models: [],
      commands: { install: null, signIn: null, update: null }, sessionKeeps: { model: true, permission: true },
      permissions: ["edit"], mcp: "session", versionFloor: "1.0",
    }] });
    const chat = mount("devroll-chat", client);
    chat.threadId = thread.id;
    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(part(chat, "turn").querySelector(".meta .truncate")?.textContent).toBe("Served name · Work");
    const message = { ...AGENT_MESSAGE, author: { ...AGENT_MESSAGE.author, name: AGENT.agent } };
    daemon.emit({ type: "thread.updated", thread: { ...thread, messages: [message] } });
    expect(parts(chat, "[data-message-id] .meta .truncate")[0]?.textContent).toBe("Served name · Work");
  });

  it("hides Undo for an unchanged checkpoint even after earlier file edits", async () => {
    const { chat } = await openChat(fakeThread({ lastTurnId: "turn-0002", lastTurnChanged: false, changedFiles: ["old.ts"] }));
    expect(part(chat, "undo").hidden).toBe(true);
    expect(part(chat, "turn-actions").hidden).toBe(true);
  });

  it("renders the thread's messages with author, time, context and attachments", async () => {
    const thread = fakeThread({ agent: AGENT, messages: [fakeMessage({ text: "Make it blue", context: CONTEXT, attachments: [ATTACHMENT] }), AGENT_MESSAGE] });
    const { chat } = await openChat(thread);
    const messages = parts(chat, "[data-message-id]");
    expect(messages.map((node) => [node.dataset.messageId, node.dataset.author])).toEqual([["msg-0001", "user"], ["msg-0002", "agent"]]);
    expect(messages[0]?.querySelector(".body")?.textContent).toBe("Make it blue");
    expect(messages[0]?.querySelector('[data-role="context"]')?.textContent).toBe("src/App.tsx:12");
    expect(messages[0]?.querySelector("time")?.getAttribute("datetime")).toBe(thread.messages[0]?.createdAt);
    expect(messages[1]?.querySelector(".meta")?.textContent).toContain("Claude Code · Claude");
    // The owner's message leads with what it points at; the agent's with who answered.
    expect(Array.from(messages[0]?.children ?? [], (node) => node.className)).toEqual(["meta sr-only", "thumbs", "chip", "body"]);
    expect(messages[1]?.firstElementChild?.className).toBe("meta");
    expect(messages[1]?.querySelector('[data-role="context"]')).toBeNull();
    expect(part(chat, "empty").hidden).toBe(true);
    await vi.waitFor(() => expect(part<HTMLImageElement>(chat, "attachment").getAttribute("src")).toBe("http://daemon.test/thread-0001/att-0001"));
  });

  it("offers starter prompts in an empty chat, and others once an element is picked", async () => {
    const { chat, text } = await openChat();
    const labels = () => parts(chat, '[data-role="starter"]').map((node) => node.textContent);
    expect(part(chat, "empty").querySelector("h2")?.textContent).toBe("What should change?");
    expect(labels()).toEqual(["Add a section…", "Give me two alternatives for…", "Tighten the spacing at 390 px", "Review this screen for consistency"]);
    parts(chat, '[data-role="starter"]')[2]?.click();
    expect(text.value).toBe("Tighten the spacing at 390 px.");
    expect(chat.shadowRoot?.activeElement).toBe(text);
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false);

    chat.pendingContext = CONTEXT;
    expect(labels()[0]).toBe("Change this…");
    chat.elementStarters = [{ label: "Rename it", text: "Rename this to " }];
    expect(labels()).toEqual(["Rename it"]);
  });

  it("shows the empty state for a new thread and keeps message nodes when more arrive", async () => {
    const { chat, daemon } = await openChat();
    expect(part(chat, "empty").hidden).toBe(false);
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, messages: [fakeMessage()] }) });
    const [first] = parts(chat, "[data-message-id]");
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, messages: [fakeMessage(), AGENT_MESSAGE] }) });
    expect(parts(chat, "[data-message-id]")).toHaveLength(2);
    expect(parts(chat, "[data-message-id]")[0]).toBe(first);
  });

  it("streams the agent's draft, then replaces it with the finished message", async () => {
    const { chat, daemon } = await openChat(fakeThread({ agent: AGENT, messages: [fakeMessage()] }));
    const draft = part(chat, "draft");
    expect(draft.hidden).toBe(true);

    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(draft.hidden).toBe(false);
    expect(draft.getAttribute("aria-live")).toBe("polite");
    expect(draft.hasAttribute("data-streaming")).toBe(true);
    expect(part(chat, "status").textContent).toBe("Claude Code is working…");
    expect(part(chat, "stop").hidden).toBe(false);
    expect(part(chat, "send").hidden).toBe(true);

    for (const text of ["Hel", "lo ", "world"]) daemon.emit(delta(text));
    expect(draft.querySelector(".body")?.textContent).toBe("Hello world");

    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "completed", draftText: "Hello world" }) });
    expect(draft.hidden).toBe(false);
    expect(draft.hasAttribute("data-streaming")).toBe(false);
    expect(part(chat, "stop").hidden).toBe(true);

    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, messages: [fakeMessage(), { ...AGENT_MESSAGE, text: "Hello world" }] }) });
    expect(draft.hidden).toBe(true);
    expect(parts(chat, "[data-message-id]")).toHaveLength(2);
  });

  it("shows one line for what the agent is doing, with the tool calls behind it", async () => {
    const { chat, daemon } = await openChat();
    const tool = { toolCallId: "call-1", name: "Edit", summary: "src/design/hero.frame.svelte", ok: null };
    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(part(chat, "activity").textContent).toBe("Thinking…");
    expect(has(chat, "tools-used")).toBe(false);

    daemon.emit({ type: "turn.updated", turn: fakeTurn({ tools: [tool] }) });
    expect(part(chat, "activity").textContent).toBe("Editing hero.frame.svelte…");
    expect(parts(chat, '[data-role="tool"]').map((node) => [node.dataset.state, node.textContent])).toEqual([["running", "Editsrc/design/hero.frame.svelterunning"]]);

    daemon.emit({ type: "turn.updated", turn: fakeTurn({ tools: [{ ...tool, ok: true }, { ...tool, toolCallId: "call-2", name: "Bash", summary: "pnpm test", ok: false }] }) });
    const used = part<HTMLDetailsElement>(chat, "tools-used");
    expect(used.open).toBe(false);
    expect(used.querySelector(".count")?.textContent).toBe("2");
    expect(part(chat, "activity").textContent).toBe("Running pnpm test…");
    expect(parts(chat, '[data-role="tool"]').map((node) => node.dataset.state)).toEqual(["done", "failed"]);
  });

  it("puts a turn's activity in plain words", () => {
    const tool = (name: string, summary: string, ok: boolean | null = null) => ({ toolCallId: name, name, summary, ok });
    expect(activityText({ status: "running", tools: [] })).toBe("Thinking…");
    expect(activityText({ status: "running", tools: [tool("Read", "/repo/src/App.tsx", true), tool("Grep", "TODO")] })).toBe("Searching TODO…");
    expect(activityText({ status: "running", tools: [tool("mcp__designplane__list_frames", "")] })).toBe("Using mcp__designplane__list_frames…");
    expect(activityText({ status: "running", tools: [tool("Task", "plan the change")] })).toBe("Using Task: plan the change");
    expect(activityText({ status: "awaiting-approval", tools: [tool("Bash", "rm -rf dist")] })).toBe("Waiting for your approval");
    expect(activityText({ status: "completed", tools: [tool("Edit", "a", true)] })).toBe("Used 1 tool");
    expect(activityText({ status: "completed", tools: [] })).toBe("");
  });

  it("says quietly that a turn failed or was stopped", async () => {
    const { chat, daemon } = await openChat(fakeThread({ agent: AGENT, messages: [fakeMessage()] }));
    expect(part(chat, "notice").hidden).toBe(true);
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "failed" }) });
    expect(part(chat, "notice").textContent).toBe("The agent's turn failed.");
    expect(part(chat, "status").textContent).toBe("The agent's turn failed.");
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "cancelled" }) });
    expect(part(chat, "notice").textContent).toBe("You stopped this turn.");
    expect(part(chat, "turn").hidden).toBe(true);
  });

  it("says that a request goes on below until its end was in view", async () => {
    const { chat, daemon } = await openChat(fakeThread({ agent: AGENT }));
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "awaiting-approval", approval: { approvalId: "approval-1", toolName: "Bash", summary: "long" } }) });
    const request = part(chat, "approval").querySelector("pre")!;
    const more = part(chat, "approval-more");
    expect(more.textContent).toBe("Scroll to read the whole request");
    expect(more.hidden).toBe(true);
    Object.defineProperties(request, { scrollHeight: { value: 300 }, clientHeight: { value: 168 } });
    request.dispatchEvent(new Event("scroll"));
    expect(more.hidden).toBe(false);
    request.scrollTop = 132;
    request.dispatchEvent(new Event("scroll"));
    expect(more.hidden).toBe(true);
    request.scrollTop = 0;
    request.dispatchEvent(new Event("scroll"));
    expect(more.hidden).toBe(true);
  });

  it("answers an approval request with Allow or Deny", async () => {
    const { chat, client, daemon } = await openChat();
    const respond = vi.spyOn(client, "respondApproval");
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "awaiting-approval", approval: { approvalId: "approval-1", toolName: "Bash", summary: "rm -rf dist" } }) });
    expect(part(chat, "approval").textContent).toContain("Allow Bash?");
    expect(part(chat, "approval").querySelector("pre")?.textContent).toBe("rm -rf dist");
    expect(part(chat, "approval").textContent).toContain("rm -rf dist");
    expect(part(chat, "status").textContent).toBe("Waiting for your approval");

    part(chat, "approval-allow").click();
    expect(respond).toHaveBeenLastCalledWith("thread-0001", "approval-1", { behavior: "allow" });
    expect(part<HTMLButtonElement>(chat, "approval-deny").disabled).toBe(true);
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "approval-deny").disabled).toBe(false));
    part(chat, "approval-deny").click();
    expect(respond).toHaveBeenLastCalledWith("thread-0001", "approval-1", { behavior: "deny" });
    expect(daemon.lines()).toEqual(["POST /threads/thread-0001/approvals/approval-1", "POST /threads/thread-0001/approvals/approval-1"]);

    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(has(chat, "approval")).toBe(false);
  });

  it("does not take a second click for an answer to the approval that follows", async () => {
    const { chat, client, daemon } = await openChat();
    const respond = vi.spyOn(client, "respondApproval");
    const ask = (approvalId: string) => daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "awaiting-approval", approval: { approvalId, toolName: "Bash", summary: approvalId } }) });
    ask("approval-1");
    part(chat, "approval-allow").click();
    ask("approval-2");
    part(chat, "approval-allow").click();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(part<HTMLButtonElement>(chat, "approval-deny").disabled).toBe(false);
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "approval-allow").disabled).toBe(false), { timeout: 2000 });
    part(chat, "approval-allow").click();
    expect(respond).toHaveBeenLastCalledWith("thread-0001", "approval-2", { behavior: "allow" });
  });

  it("keeps what is typed while a message is on its way", async () => {
    const { chat, client, text } = await openChat();
    let answer: () => void = () => undefined;
    vi.spyOn(client, "postMessage").mockImplementation(() => new Promise((resolve) => { answer = () => resolve(fakeThread()); }));
    enter(text, "First");
    part(chat, "send").click();
    await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalled());
    enter(text, "First and then the next");
    answer();
    await vi.waitFor(() => expect(text.value).toBe("and then the next"));
  });

  it("keeps the whole of a new text that only begins like the one on its way", async () => {
    const { chat, client, text } = await openChat();
    let answer: () => void = () => undefined;
    vi.spyOn(client, "postMessage").mockImplementation(() => new Promise((resolve) => { answer = () => resolve(fakeThread()); }));
    enter(text, "Hi");
    part(chat, "send").click();
    await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalled());
    enter(text, "Highlight the button");
    answer();
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false));
    expect(text.value).toBe("Highlight the button");
  });

  it("lets go of a sent element whose screenshot arrived while the message was sent, but not of a newer one", async () => {
    const { chat, client, text } = await openChat();
    let answer: () => void = () => undefined;
    vi.spyOn(client, "postMessage").mockImplementation(() => new Promise((resolve) => { answer = () => resolve(fakeThread()); }));
    for (const next of [CONTEXT, { ...CONTEXT }]) {
      chat.pendingContext = CONTEXT;
      chat.pendingScreenshot = null;
      enter(text, "Shorten this");
      part(chat, "send").click();
      chat.pendingContext = next;
      chat.pendingScreenshot = new Blob(["png"], { type: "image/png" });
      answer();
      await vi.waitFor(() => expect(text.value).toBe(""));
      expect(chat.pendingContext).toBe(next === CONTEXT ? null : next);
    }
  });

  it("does not take over a chat opened at another place while the first message's thread is made", async () => {
    const { client } = await loadedClient({ homes: [fakeHome()], defaults: { agent: AGENT } });
    let made: () => void = () => undefined;
    vi.spyOn(client, "createThread").mockImplementation(() => new Promise((resolve) => { made = () => resolve(fakeThread({ agent: AGENT })); }));
    const post = vi.spyOn(client, "postMessage").mockResolvedValue(fakeThread({ agent: AGENT }));
    const chat = mount("devroll-chat", client);
    const text = part<HTMLTextAreaElement>(chat, "text");
    const here = new Map<string, string>();
    const there = new Map<string, string>();
    chat.drafts = here;
    enter(text, "About the first frame");
    part(chat, "send").click();
    await vi.waitFor(() => expect(client.createThread).toHaveBeenCalled());
    chat.drafts = there;
    enter(text, "About the second frame");
    const created = vi.fn();
    chat.addEventListener("devroll-thread-created", created);
    made();
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false));
    expect(post).toHaveBeenCalledWith("thread-0001", expect.objectContaining({ text: "About the first frame" }));
    expect(chat.threadId).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(text.value).toBe("About the second frame");
    expect([...there.values()]).toEqual(["About the second frame"]);
    expect([...here.values()]).toEqual([]);
  });

  it("sends nothing when the chat was opened at another place while the agents were listed", async () => {
    const { client } = await loadedClient({ homes: [fakeHome()], defaults: { agent: AGENT } });
    const ready = client.getState();
    let listed = false;
    vi.spyOn(client, "getState").mockImplementation(() => (listed ? ready : { ...ready, connection: "loading" }));
    const create = vi.spyOn(client, "createThread").mockResolvedValue(fakeThread({ agent: AGENT }));
    vi.spyOn(client, "postMessage").mockResolvedValue(fakeThread({ agent: AGENT }));
    const tell: ((state: ReturnType<typeof client.getState>) => void)[] = [];
    vi.spyOn(client, "subscribe").mockImplementation((listener) => { tell.push(listener); return () => undefined; });
    const chat = mount("devroll-chat", client);
    chat.agentRouting = true;
    const text = part<HTMLTextAreaElement>(chat, "text");
    chat.drafts = new Map();
    enter(text, "About the first frame");
    part(chat, "send").click();
    const there = new Map<string, string>();
    chat.drafts = there;
    enter(text, "About the second frame");
    listed = true;
    for (const listener of tell) listener(ready);
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false));
    expect(create).not.toHaveBeenCalled();
    expect(text.value).toBe("About the second frame");
  });

  it("does not send while a new agent choice is on its way", async () => {
    const { chat, client, text } = await openChat();
    let answer: () => void = () => undefined;
    vi.spyOn(client, "setAgent").mockImplementation(() => new Promise((resolve) => { answer = () => resolve(fakeThread()); }));
    const post = vi.spyOn(client, "postMessage");
    enter(text, "Hi");
    chat.shadowRoot!.querySelector("devroll-agent-picker")!.dispatchEvent(new CustomEvent("devroll-agent-change", { detail: { value: AGENT } }));
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(true);
    // A second choice, such as the permission, can follow at once.
    expect(chat.shadowRoot!.querySelector("devroll-agent-picker")!.disabled).toBe(false);
    part(chat, "send").click();
    expect(post).not.toHaveBeenCalled();
    answer();
    await vi.waitFor(() => expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false));
  });

  it("creates the thread on the first send, then posts the message with what was picked", async () => {
    const created = fakeThread({ id: "thread-0002", kind: "comment", anchor: CONTEXT, agent: AGENT });
    const posted = { ...created, messages: [fakeMessage({ text: "Make it blue", context: CONTEXT })] };
    const { daemon, client } = await loadedClient({ homes: [fakeHome()], defaults: { agent: AGENT } },
      ({ path }) => ({ thread: path === "/threads" ? created : posted }));
    const post = vi.spyOn(client, "postMessage");
    const events = recordEvents("devroll-thread-created", "devroll-context-cleared", "devroll-message-sent");
    const chat = mount("devroll-chat", client);
    const screenshot = new Blob(["fake png"], { type: "image/png" });
    chat.kind = "comment";
    chat.pendingContext = CONTEXT;
    chat.pendingScreenshot = screenshot;
    expect(part(chat, "pending").hidden).toBe(false);
    expect(part(chat, "pending-label").textContent).toBe("src/App.tsx:12");

    const text = part<HTMLTextAreaElement>(chat, "text");
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(true);
    enter(text, "  Make it blue ");
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false);
    part(chat, "send").click();
    expect(part(chat, "status").textContent).toBe("Sending…");

    await vi.waitFor(() => expect(events.map(({ type }) => type)).toEqual(["devroll-thread-created", "devroll-context-cleared", "devroll-message-sent"]));
    expect(daemon.lines()).toEqual(["POST /threads", "POST /threads/thread-0002/messages"]);
    expect(daemon.calls[0]?.json).toEqual({ kind: "comment", anchor: CONTEXT, agent: AGENT });
    expect(post).toHaveBeenCalledWith("thread-0002", { text: "Make it blue", context: CONTEXT, runAgent: true, screenshots: [screenshot] });
    expect(events[0]?.detail).toEqual({ thread: created });
    expect(events[2]?.detail).toEqual({ threadId: "thread-0002" });
    expect(chat.threadId).toBe("thread-0002");
    expect(chat.pendingContext).toBeNull();
    expect(chat.pendingScreenshot).toBeNull();
    expect(part(chat, "pending").hidden).toBe(true);
    expect(text.value).toBe("");
    expect(chat.shadowRoot?.activeElement).toBe(text);
    expect(parts(chat, "[data-message-id]")).toHaveLength(1);
  });

  it("sends on Ctrl+Enter and Cmd+Enter, never while an input method composes, and Escape leaves the field", async () => {
    const { client, text } = await openChat();
    const post = vi.spyOn(client, "postMessage").mockResolvedValue(fakeThread({ agent: AGENT }));
    enter(text, "Hi");
    expect(pressEnter(text, false, { isComposing: true })).toBe(true);
    expect(pressEnter(text, false, { keyCode: 229 })).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(pressEnter(text, false, { ctrlKey: true })).toBe(false);
    await vi.waitFor(() => expect(text.value).toBe(""));
    enter(text, "Again");
    expect(pressEnter(text, false, { metaKey: true })).toBe(false);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    text.focus();
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(text.ownerDocument.activeElement).not.toBe(text);
  });

  it("sends on Enter, not on Shift+Enter, and not while a turn runs", async () => {
    const { chat, client, daemon, text } = await openChat();
    const post = vi.spyOn(client, "postMessage").mockResolvedValue(fakeThread({ agent: AGENT }));
    enter(text, "Hi");
    expect(pressEnter(text, true)).toBe(true);
    expect(post).not.toHaveBeenCalled();

    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(part<HTMLButtonElement>(chat, "send-only").disabled).toBe(true);
    pressEnter(text);
    expect(post).not.toHaveBeenCalled();

    daemon.emit({ type: "turn.updated", turn: fakeTurn({ status: "completed" }) });
    expect(pressEnter(text)).toBe(false);
    expect(post).toHaveBeenCalledWith("thread-0001", { text: "Hi", context: null, runAgent: true, screenshots: [] });
    await vi.waitFor(() => expect(text.value).toBe(""));
  });

  it("sets the thread's agent before the first built-in turn of a thread that has none", async () => {
    const { client, text, chat } = await openChat(fakeThread());
    const order: string[] = [];
    const record = (name: string) => async () => {
      order.push(name);
      return fakeThread({ agent: AGENT });
    };
    vi.spyOn(client, "setAgent").mockImplementation(record("setAgent"));
    vi.spyOn(client, "postMessage").mockImplementation(record("postMessage"));
    enter(text, "Hi");
    part(chat, "send").click();
    await vi.waitFor(() => expect(order).toEqual(["setAgent", "postMessage"]));
    expect(client.setAgent).toHaveBeenCalledWith("thread-0001", AGENT);
  });

  it("shows the daemon's message when a send fails and keeps the text", async () => {
    const { chat, text } = await openChat(undefined, () => errorResponse(409, "thread_claimed", "Another agent holds this thread."));
    enter(text, "Hi");
    part(chat, "send").click();
    await vi.waitFor(() => expect(part(chat, "error").hidden).toBe(false));
    expect(part(chat, "error").textContent).toBe("Another agent holds this thread.");
    expect(part(chat, "error").getAttribute("role")).toBe("alert");
    expect(text.value).toBe("Hi");
    part(chat, "error-dismiss").click();
    expect(part(chat, "error").hidden).toBe(true);
  });

  it("asks for an agent when none is chosen, without sending", async () => {
    const { daemon, client } = await loadedClient({ threads: [fakeThread()] });
    const chat = mount("devroll-chat", client);
    chat.threadId = "thread-0001";
    const text = part<HTMLTextAreaElement>(chat, "text");
    enter(text, "Hi");
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(true);
    expect(part(chat, "send").title).toBe("Choose an agent first");
    expect(part<HTMLButtonElement>(chat, "send-only").disabled).toBe(false);
    const picker = chat.shadowRoot?.querySelector("devroll-agent-picker");
    expect(picker && part(picker, "agent-pill").hasAttribute("data-empty")).toBe(true);
    expect(picker && part(picker, "agent-label").textContent).toBe("Choose an agent");
    pressEnter(text);
    expect(part(chat, "error").textContent).toContain("Choose an agent");
    expect(daemon.calls).toEqual([]);
  });

  it("waits for the agents to be listed when a message is sent right after the chat opens, instead of asking for an agent", async () => {
    const thread = fakeThread();
    const daemon = fakeDaemon({ threads: [thread], homes: [fakeHome()], defaults: { agent: AGENT } }, () => ({ thread: fakeThread({ agent: AGENT, updatedAt: NOW_LATER }) }));
    const client = createIterationClient(daemon.transport);
    const chat = mount("devroll-chat", client);
    chat.threadId = thread.id;
    const listing = client.refresh();
    const text = part<HTMLTextAreaElement>(chat, "text");
    enter(text, "Hi");
    // The choice comes with the listing: until then Send is not refused for the lack of one.
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(false);
    expect(part(chat, "send").title).toBe("Send (Enter)");
    pressEnter(text);
    expect(part(chat, "error").hidden).toBe(true);
    expect(part(chat, "status").textContent).toBe("Getting the agents ready…");
    const posts = () => daemon.lines().filter((line) => line.startsWith("POST"));
    expect(posts()).toEqual([]);
    // A second Enter meanwhile sends nothing twice.
    pressEnter(text);

    await listing;
    await vi.waitFor(() => expect(posts()).toEqual(["POST /threads/thread-0001/agent", "POST /threads/thread-0001/messages"]));
    expect(daemon.calls.find(({ path }) => path.endsWith("/agent"))?.json).toEqual({ agent: AGENT });
    await vi.waitFor(() => expect(text.value).toBe(""));
    expect(part(chat, "error").hidden).toBe(true);
  });

  it("asks for an agent after all when the listing brings none, and sends nothing when the daemon is gone meanwhile", async () => {
    const daemon = fakeDaemon({ threads: [fakeThread()] });
    const client = createIterationClient(daemon.transport);
    const chat = mount("devroll-chat", client);
    chat.threadId = "thread-0001";
    const text = part<HTMLTextAreaElement>(chat, "text");
    let listing = client.refresh();
    enter(text, "Hi");
    pressEnter(text);
    expect(part(chat, "error").hidden).toBe(true);
    await listing;
    await vi.waitFor(() => expect(part(chat, "error").textContent).toContain("Choose an agent"));
    expect(text.value).toBe("Hi");
    expect(part<HTMLButtonElement>(chat, "send").disabled).toBe(true);

    part(chat, "error-dismiss").click();
    listing = client.refresh();
    pressEnter(text);
    expect(part(chat, "status").textContent).toBe("Getting the agents ready…");
    chat.client = null;
    await listing;
    await vi.waitFor(() => expect(part(chat, "status").textContent).toBe(""));
    expect(part(chat, "error").hidden).toBe(true);
    expect(text.value).toBe("Hi");
    expect(daemon.lines().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("sends without running the built-in agent from the menu beside Send, and says it waits for an external one", async () => {
    const { chat, client, daemon, text } = await openChat();
    const post = vi.spyOn(client, "postMessage").mockResolvedValue(fakeThread({ agent: AGENT }));
    enter(text, "For the other agent");
    const menu = part(chat, "send-options");
    expect(menu.hidden).toBe(true);
    part(chat, "send-menu").click();
    expect(menu.hidden).toBe(false);
    expect(part(chat, "send-menu").getAttribute("aria-expanded")).toBe("true");
    expect(menu.contains(part(chat, "send-only"))).toBe(true);
    expect(chat.shadowRoot?.activeElement).toBe(part(chat, "send-only"));
    part(chat, "send-only").click();
    expect(menu.hidden).toBe(true);
    await vi.waitFor(() => expect(text.value).toBe(""));
    expect(post).toHaveBeenCalledWith("thread-0001", expect.objectContaining({ text: "For the other agent", runAgent: false }));
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, messages: [fakeMessage()] }) });
    expect(part(chat, "status").textContent).toBe("Waiting for an external agent");
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, messages: [fakeMessage(), AGENT_MESSAGE] }) });
    expect(part(chat, "status").textContent).toBe("");
  });

  it("stops a running turn and undoes the last one", async () => {
    const { chat, client, daemon } = await openChat(fakeThread({ agent: AGENT, lastTurnId: "turn-0001" }));
    const cancel = vi.spyOn(client, "cancelTurn");
    const undo = vi.spyOn(client, "undoTurn");
    expect(part(chat, "undo").hidden).toBe(false);
    part(chat, "undo").click();
    expect(undo).not.toHaveBeenCalled();
    expect(part(chat, "turn-actions").textContent).toContain("puts back the files this turn changed");
    part(chat, "undo-cancel").click();
    expect(part(chat, "undo").hidden).toBe(false);
    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    expect(undo).toHaveBeenCalledWith("thread-0001", { turnId: "turn-0001" });
    expect(daemon.calls.at(-1)).toMatchObject({ path: "/threads/thread-0001/undo", json: { turnId: "turn-0001" } });

    daemon.emit({ type: "turn.updated", turn: fakeTurn({ turnId: "turn-0002" }) });
    expect(part(chat, "undo").hidden).toBe(true);
    part(chat, "stop").click();
    expect(cancel).toHaveBeenCalledWith("thread-0001");
    await vi.waitFor(() => expect(daemon.lines()).toEqual(["POST /threads/thread-0001/undo", "POST /threads/thread-0001/cancel"]));
  });

  it("asks about one turn: the question closes when another turn has ended on the thread since", async () => {
    const { chat, client, daemon } = await openChat(fakeThread({ agent: AGENT, lastTurnId: "turn-0001" }));
    const undo = vi.spyOn(client, "undoTurn");
    part(chat, "undo").click();
    expect(part(chat, "undo-confirm").closest<HTMLElement>(".confirm")?.hidden).toBe(false);

    // Another tab ran a turn on this thread while the question was open.
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, lastTurnId: "turn-0002", updatedAt: NOW_LATER }) });
    expect(part(chat, "undo-confirm").closest<HTMLElement>(".confirm")?.hidden).toBe(true);
    expect(part(chat, "undo").hidden).toBe(false);
    expect(undo).not.toHaveBeenCalled();

    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    expect(undo).toHaveBeenCalledWith("thread-0001", { turnId: "turn-0002" });
  });

  it("says how many files an undo left because somebody else may have changed them, lists them, and undoes those too once that is confirmed", async () => {
    const thread = fakeThread({ agent: AGENT, lastTurnId: "turn-0001" });
    const answers = [
      { thread, restored: ["src/a.ts"], skipped: [], ambiguous: ["src/b.ts", "src/c.ts"], wholeFolder: false, undone: false },
      { thread: fakeThread({ agent: AGENT, updatedAt: NOW_LATER }), restored: ["src/b.ts", "src/c.ts"], skipped: [], ambiguous: [], wholeFolder: false, undone: true },
    ];
    const { chat, daemon } = await openChat(thread, () => answers.shift());
    expect(part(chat, "undo-result").hidden).toBe(true);
    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    await vi.waitFor(() => expect(part(chat, "undo-result").hidden).toBe(false));
    expect(part(chat, "undo-left").textContent).toBe("2 files were left alone: the agent's own edits do not explain everything that changed in them.");
    expect(part(chat, "undo-left").getAttribute("role")).toBe("status");
    expect(part(chat, "undo-ambiguous").textContent).toBe("Undo those too");
    expect(part(chat, "undo").hidden).toBe(false);
    expect(part(chat, "undo-ambiguous-question").hidden).toBe(true);

    // The paths are shown before anything more is undone.
    part(chat, "undo-ambiguous").click();
    expect(part(chat, "undo-ambiguous-question").hidden).toBe(false);
    expect(part(chat, "undo-result").hidden).toBe(true);
    expect(parts(chat, '[data-role="undo-ambiguous-paths"] li').map((node) => node.textContent)).toEqual(["src/b.ts", "src/c.ts"]);
    expect(part(chat, "undo-ambiguous-question").textContent).toContain("Some of it may be yours or another agent's.");
    expect(part(chat, "undo-ambiguous-confirm").textContent).toBe("Undo these 2 files");
    expect(chat.shadowRoot?.activeElement).toBe(part(chat, "undo-ambiguous-cancel"));
    part(chat, "undo-ambiguous-cancel").click();
    expect(part(chat, "undo-ambiguous-question").hidden).toBe(true);
    expect(part(chat, "undo-result").hidden).toBe(false);
    expect(daemon.calls).toHaveLength(1);

    part(chat, "undo-ambiguous").click();
    part(chat, "undo-ambiguous-confirm").click();
    expect(daemon.calls).toHaveLength(2);
    expect(daemon.calls.at(-1)).toMatchObject({ path: "/threads/thread-0001/undo", json: { turnId: "turn-0001", ambiguous: ["src/b.ts", "src/c.ts"] } });
    // The turn is undone: nothing is left to offer.
    await vi.waitFor(() => expect(part(chat, "turn-actions").hidden).toBe(true));
  });

  it("names one file that was left alone as one, and forgets it with the turn", async () => {
    const thread = fakeThread({ agent: AGENT, lastTurnId: "turn-0001" });
    const { chat, daemon } = await openChat(thread, () => ({ thread, restored: [], skipped: [], ambiguous: ["src/only.ts"], wholeFolder: false, undone: false }));
    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    await vi.waitFor(() => expect(part(chat, "undo-result").hidden).toBe(false));
    expect(part(chat, "undo-left").textContent).toBe("1 file was left alone: the agent's own edits do not explain everything that changed in it.");
    part(chat, "undo-ambiguous").click();
    expect(part(chat, "undo-ambiguous-confirm").textContent).toBe("Undo this file");

    // Another turn ended on the thread: what was left is that turn's, not this one's.
    daemon.emit({ type: "thread.updated", thread: fakeThread({ agent: AGENT, lastTurnId: "turn-0002", updatedAt: NOW_LATER }) });
    expect(part(chat, "undo-ambiguous-question").hidden).toBe(true);
    expect(part(chat, "undo-result").hidden).toBe(true);
    expect(part(chat, "undo").hidden).toBe(false);
  });

  it("asks a second time before an undo that restores the whole project folder", async () => {
    const thread = fakeThread({ agent: AGENT, lastTurnId: "turn-0001" });
    const asks = { thread, restored: [], skipped: [], ambiguous: [], wholeFolder: true, undone: false, needsConfirmation: "whole-folder" };
    const done = { thread: fakeThread({ agent: AGENT, updatedAt: NOW_LATER }), restored: ["src/a.ts"], skipped: [], ambiguous: [], wholeFolder: true, undone: true };
    const { chat, daemon } = await openChat(thread, ({ json }) => ((json as { wholeFolder?: boolean }).wholeFolder ? done : asks));
    const sent = () => daemon.calls.map(({ json }) => json);

    part(chat, "undo").click();
    expect(part(chat, "undo-folder").hidden).toBe(true);
    part(chat, "undo-confirm").click();
    await vi.waitFor(() => expect(part(chat, "undo-folder").hidden).toBe(false));
    expect(sent()).toEqual([{ turnId: "turn-0001" }]);
    expect(part(chat, "undo-folder").getAttribute("role")).toBe("group");
    expect(part(chat, "undo-folder").textContent).toContain("restores the whole project folder to how it was before that turn");
    expect(part(chat, "undo-folder").textContent).toContain("every change made since then, by you or by an agent, is lost");
    expect(part(chat, "undo").hidden).toBe(true);
    expect(part(chat, "undo-result").hidden).toBe(true);
    expect(chat.shadowRoot?.activeElement).toBe(part(chat, "undo-folder-cancel"));

    // Declined: nothing more was sent, and the turn can still be undone.
    part(chat, "undo-folder-cancel").click();
    expect(part(chat, "undo-folder").hidden).toBe(true);
    expect(part(chat, "undo").hidden).toBe(false);
    expect(sent()).toHaveLength(1);

    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    await vi.waitFor(() => expect(part(chat, "undo-folder").hidden).toBe(false));
    part(chat, "undo-folder-confirm").click();
    expect(sent()).toEqual([{ turnId: "turn-0001" }, { turnId: "turn-0001" }, { turnId: "turn-0001", wholeFolder: true }]);
    await vi.waitFor(() => expect(part(chat, "turn-actions").hidden).toBe(true));
  });

  it("does not ask about the whole folder on a thread the user has left since", async () => {
    const thread = fakeThread({ agent: AGENT, lastTurnId: "turn-0001" });
    const other = fakeThread({ id: "thread-0002", agent: AGENT, lastTurnId: "turn-0009" });
    const asks = { thread, restored: [], skipped: [], ambiguous: [], wholeFolder: true, undone: false, needsConfirmation: "whole-folder" };
    const { client, daemon } = await loadedClient({ threads: [thread, other], homes: [fakeHome()], defaults: { agent: AGENT } }, () => asks);
    const chat = mount("devroll-chat", client);
    chat.threadId = thread.id;
    part(chat, "undo").click();
    part(chat, "undo-confirm").click();
    chat.threadId = other.id;
    await vi.waitFor(() => expect(daemon.calls).toHaveLength(1));
    await Promise.resolve();
    expect(part(chat, "undo-folder").hidden).toBe(true);
    expect(part(chat, "undo").hidden).toBe(false);
  });

  it("puts Undo under the reply of the turn it undoes", async () => {
    const reply = { ...AGENT_MESSAGE, turnId: "turn-0001" };
    const later = fakeMessage({ id: "msg-0003", text: "One more thing" });
    const { chat } = await openChat(fakeThread({ agent: AGENT, lastTurnId: "turn-0001", messages: [fakeMessage(), reply, later] }));
    const [, second, third] = parts(chat, "[data-message-id]");
    expect(part(chat, "turn-actions").previousElementSibling).toBe(second);
    expect(part(chat, "turn-actions").nextElementSibling).toBe(third);
  });

  it("closes the send menu on Escape and gives the keyboard back", async () => {
    const { chat } = await openChat();
    part(chat, "send-menu").click();
    part(chat, "send-only").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(part(chat, "send-options").hidden).toBe(true);
    expect(chat.shadowRoot?.activeElement).toBe(part(chat, "send-menu"));
  });

  it("changes the thread's agent from the picker, and shows a refusal", async () => {
    const { chat, daemon } = await openChat(undefined, () => errorResponse(409, "turn_running", "Wait for the turn to finish."));
    const picker = chat.shadowRoot?.querySelector("devroll-agent-picker");
    if (!picker) throw new Error("No picker");
    expect(picker.value).toEqual(AGENT);
    option(picker, "permission-option", "read-only").click();
    expect(daemon.calls).toEqual([{ method: "POST", path: "/threads/thread-0001/agent", json: { agent: { ...AGENT, permission: "read-only" } }, form: undefined }]);
    await vi.waitFor(() => expect(part(chat, "error").textContent).toBe("Wait for the turn to finish."));
    expect(picker.value).toEqual(AGENT);
  });

  it("keeps the unsent text of each thread", async () => {
    const { chat, text } = await openChat();
    enter(text, "for the thread");
    chat.threadId = null;
    expect(text.value).toBe("");
    enter(text, "for a new thread");
    chat.threadId = "thread-0001";
    expect(text.value).toBe("for the thread");
    chat.threadId = null;
    expect(text.value).toBe("for a new thread");
  });

  it("removes the attached element when asked and tells the host", async () => {
    const { chat } = await openChat();
    const events = recordEvents("devroll-context-cleared");
    chat.pendingContext = { ...CONTEXT, target: CONTEXT.target && { ...CONTEXT.target, sourceLocation: null } };
    expect(part(chat, "pending-label").textContent).toBe("main > h1");
    part(chat, "pending-remove").click();
    expect(chat.pendingContext).toBeNull();
    expect(part(chat, "pending").hidden).toBe(true);
    expect(events).toHaveLength(1);
  });

  it("shows markup in agent text as text", async () => {
    const text = 'Use <img src=x onerror="alert(1)"> and `<b>bold</b>` here.\n\n```html\n<script>alert(2)</script>\n```\n\nDone <a href="javascript:alert(3)">link</a>';
    const { chat, daemon } = await openChat(fakeThread({ agent: AGENT, messages: [{ ...AGENT_MESSAGE, text }] }));
    daemon.emit({ type: "turn.updated", turn: fakeTurn({ turnId: "turn-0002", draftText: "<iframe src=x></iframe>" }) });
    expect(parts(chat, ".body img, .body script, .body a, .body b, .body iframe")).toEqual([]);
    const body = parts(chat, "[data-message-id] .body")[0];
    expect(body?.querySelector("p")?.textContent).toBe('Use <img src=x onerror="alert(1)"> and <b>bold</b> here.');
    expect(body?.querySelector("p code")?.textContent).toBe("<b>bold</b>");
    expect(body?.querySelector("pre code")?.textContent).toBe("<script>alert(2)</script>");
    expect(part(chat, "draft").querySelector(".body")?.textContent).toBe("<iframe src=x></iframe>");
  });

  it("draws a quiet line where the agent's session changed, after the message it follows", async () => {
    const later = "2026-01-05T10:07:00.000Z";
    const compacted = { id: "marker-0001", kind: "compacted", text: "Context compacted", createdAt: later, afterMessageId: "msg-0001" };
    const thread = fakeThread({
      agent: AGENT,
      messages: [fakeMessage({ text: "Make it blue" }), AGENT_MESSAGE],
      markers: [compacted, { id: "marker-0002", kind: "something-new", text: "A line of a kind this client does not know", createdAt: later, afterMessageId: null }],
    });
    const { chat, daemon } = await openChat(thread);
    const order = () => parts(chat, '[data-message-id], [data-role="marker"]').map((node) => node.dataset.messageId ?? node.dataset.markerId);
    expect(order()).toEqual(["marker-0002", "msg-0001", "marker-0001", "msg-0002"]);
    const line = part(chat, "marker");
    expect(parts(chat, '[data-kind="compacted"]')[0]?.textContent).toMatch(/^Context compacted · .+ The agent summarised earlier parts of this conversation to make room\.$/);
    expect(parts(chat, '[data-kind="compacted"]')[0]?.title).toBe("The agent summarised earlier parts of this conversation to make room.");
    expect(parts(chat, '[data-kind="compacted"]')[0]?.querySelector("time")?.getAttribute("datetime")).toBe(later);
    expect(line.textContent).toMatch(/^A line of a kind this client does not know · /);
    expect(line.hasAttribute("title")).toBe(false);

    // A line that arrives later goes after its message and after the lines already there, and nothing is drawn twice.
    const switched = { id: "marker-0003", kind: "agent-changed", text: "Switched to Codex. Earlier messages are passed along as text.", createdAt: later, afterMessageId: "msg-0002" };
    const model = { id: "marker-0004", kind: "agent-changed", text: "Model changed to opus.", createdAt: later, afterMessageId: "msg-0002" };
    daemon.emit({ type: "thread.updated", thread: { ...thread, markers: [...(thread.markers ?? []), switched, model], updatedAt: later } });
    expect(order()).toEqual(["marker-0002", "msg-0001", "marker-0001", "msg-0002", "marker-0003", "marker-0004"]);
    const reply = fakeMessage({ id: "msg-0003", text: "And the footer" });
    daemon.emit({ type: "thread.updated", thread: { ...thread, messages: [...thread.messages, reply], markers: [compacted, switched, model], updatedAt: later } });
    expect(order()).toEqual(["msg-0001", "marker-0001", "msg-0002", "marker-0003", "marker-0004", "msg-0003"]);
  });

  it("shows on the agent button what the thread's last turn used, and nothing before a turn reported it", async () => {
    const thread = fakeThread({ agent: AGENT, messages: [fakeMessage(), AGENT_MESSAGE] });
    const { chat, daemon } = await openChat(thread);
    const picker = chat.shadowRoot?.querySelector("devroll-agent-picker") as HTMLElement;
    expect(part(picker, "usage").hidden).toBe(true);
    expect(part(picker, "session").hidden).toBe(true);
    const session = {
      model: "fake-model-1", turns: 2, updatedAt: NOW_LATER,
      lastTurn: { inputTokens: 22_440, cachedInputTokens: 22_438, outputTokens: 3, costUsd: 0.0005 },
      total: { inputTokens: 58_626, cachedInputTokens: 58_620, outputTokens: 184, costUsd: 0.0025 },
    };
    daemon.emit({ type: "thread.updated", thread: { ...thread, session, updatedAt: NOW_LATER } });
    expect([part(picker, "usage").hidden, part(picker, "usage").textContent]).toEqual([false, "22k in"]);
    expect(part(picker, "agent-pill").getAttribute("aria-label")).toContain("Last turn read 22k tokens and wrote 3");
    expect(Array.from(part(picker, "session-rows").children, (node) => node.textContent)).toEqual([
      "Model", "fake-model-1", "Last turn", "22k in (100% cached) · 3 out", "This thread, 2 turns", "58k in (100% cached) · 184 out", "Cost", "under $0.01 (last turn under $0.01)",
    ]);
  });
});
