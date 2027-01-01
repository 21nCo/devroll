// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT, errorResponse, fakeHome, fakeMessage, fakeThread, fakeTurn } from "../client/test-helpers.js";
import type { AgentChoice, AgentDescription } from "../protocol.js";
import { signInCommand } from "./agent-homes.js";
import { contextLabel, relativeTime } from "./dom.js";
import { formatCost, formatTokens, NEW_SESSION_NOTE, sessionSummary, startsNewSession } from "./agent-picker.js";
import { agentForNewMessage, defineIterationElements, firstUsableChoice, MODEL_SUGGESTIONS, renderAgentText, threadTitle } from "./index.js";
import { enter, has, loadedClient, mount, part, parts, recordEvents, submit } from "./test-dom.js";

const WORK = fakeHome({
  id: "home-claude-work", label: "Work", directory: "/fake/homes/claude-work", account: null, signedIn: false,
  error: "Run the login command in this home.",
});
const CODEX = fakeHome({ id: "home-codex", agent: "codex", label: "Codex", installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null, mcpRegistered: null });
const CODEX_WORK = fakeHome({ id: "home-codex-work", agent: "codex", label: "Codex work", directory: "/fake/homes/codex-work", account: null, mcpRegistered: false });
const HOMES = [fakeHome(), WORK, CODEX, CODEX_WORK];
const DEFAULT_CLAUDE: AgentChoice = { agent: "claude-code", homeId: null, model: null, permission: "edit" };

/** An agent the page knows nothing of: everything shown about it is what the daemon serves. */
const LINE: AgentDescription = {
  kind: "line-agent", displayName: "Line Agent", shortName: "Line",
  home: { variable: "LINEAGENT_HOME", hint: "The folder Line Agent keeps its settings in.", example: "/Users/you/.lineagent-work" },
  commands: { install: "npm install -g lineagent", signIn: "lineagent login", update: "lineagent update" },
  models: [{ id: "line-large", label: "Large" }, { id: "line-small", label: "Small" }],
  mcp: "session", sessionKeeps: { model: false, permission: true }, permissions: ["edit", "read-only"], versionFloor: "1.2.0",
  mark: { viewBox: "0 0 24 24", path: "M4 6h16v2H4z" },
};
const LINE_HOME = fakeHome({ id: "default-line-agent", agent: "line-agent", label: "Line Agent default", account: null });
const LINE_OLD = fakeHome({ id: "home-line-old", agent: "line-agent", label: "Line old", directory: "/fake/homes/line-old", version: "1.0.0", meetsVersionFloor: false });
const LINE_OUT = fakeHome({ id: "home-line-out", agent: "line-agent", label: "Line out", directory: "/fake/homes/line-out", signedIn: false, account: null });
const GONE_HOME = fakeHome({
  id: "home-gone", agent: "gone-agent", label: "Gone", directory: "/fake/homes/gone", installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null,
  mcpRegistered: null, error: "No adapter for gone-agent is loaded in this daemon.", adapterLoaded: false,
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("defineIterationElements", () => {
  it("registers the four elements once", () => {
    defineIterationElements();
    const chat = customElements.get("devroll-chat");
    defineIterationElements();
    expect(customElements.get("devroll-chat")).toBe(chat);
    for (const name of ["devroll-chat", "devroll-thread-list", "devroll-agent-picker", "devroll-agent-homes"]) {
      expect(customElements.get(name)).toBeDefined();
      expect(document.createElement(name).shadowRoot?.mode).toBe("open");
    }
  });
});

describe("helpers", () => {
  it("renders paragraphs, inline code and fenced code, and an unclosed fence as code", () => {
    const host = document.createElement("div");
    host.append(renderAgentText("First `a` line\nsame paragraph\n\nSecond\n```ts\nconst a = 1;\n```\nAfter\n```\nstill streaming"));
    expect(Array.from(host.children, (node) => [node.localName, node.textContent])).toEqual([
      ["p", "First a line\nsame paragraph"], ["p", "Second"], ["pre", "const a = 1;"], ["p", "After"], ["pre", "still streaming"],
    ]);
    expect(host.querySelector("p code")?.textContent).toBe("a");
    expect(renderAgentText("").childNodes).toHaveLength(0);
  });

  it("renders bold, headings and lists, and keeps markup as text", () => {
    const host = document.createElement("div");
    host.append(renderAgentText("## Done\nChanged **two** things:\n- the `hero` title\n  on every width\n* the <b>button</b>\n\n1. First\n2) Second\nLast **unclosed line"));
    expect(Array.from(host.children, (node) => [node.localName, node.textContent])).toEqual([
      ["p", "Done"], ["p", "Changed two things:"], ["ul", "the hero title on every widththe <b>button</b>"], ["ol", "FirstSecond"], ["p", "Last **unclosed line"],
    ]);
    expect(host.querySelector("p.heading")?.textContent).toBe("Done");
    expect(host.querySelector("p strong")?.textContent).toBe("two");
    expect(Array.from(host.querySelectorAll("ul li"), (node) => node.textContent)).toEqual(["the hero title on every width", "the <b>button</b>"]);
    expect(host.querySelector("li code")?.textContent).toBe("hero");
    expect(host.querySelectorAll("b, a, img")).toHaveLength(0);
  });

  it("labels a context by source, then selector, then page", () => {
    const target = CONTEXT.target && { ...CONTEXT.target, sourceLocation: null };
    expect(contextLabel(CONTEXT)).toBe("src/App.tsx:12");
    expect(contextLabel({ ...CONTEXT, target })).toBe("main > h1");
    expect(contextLabel({ ...CONTEXT, target: null })).toBe("http://localhost:5173/");
    expect(contextLabel(null)).toBeNull();
  });

  it("formats how long ago a time was", () => {
    const now = Date.parse("2026-01-05T10:00:00.000Z");
    expect(["2026-01-05T09:59:40.000Z", "2026-01-05T09:55:00.000Z", "2026-01-05T07:00:00.000Z", "2026-01-03T10:00:00.000Z"].map((iso) => relativeTime(iso, now)))
      .toEqual(["now", "5m", "3h", "2d"]);
  });

  it("picks the first home that can run a turn", () => {
    expect(firstUsableChoice([CODEX, WORK, CODEX_WORK])).toEqual({ agent: "codex", homeId: "home-codex-work", model: null, permission: "edit" });
    expect(firstUsableChoice([fakeHome()])).toEqual(DEFAULT_CLAUDE);
    expect(firstUsableChoice([CODEX, WORK])).toBeNull();
    // A new message goes to the saved default, else to that first home.
    const saved = { agent: "line-agent", homeId: null, model: null, permission: "edit" as const };
    expect(agentForNewMessage({ defaults: { agent: saved }, homes: [fakeHome()] })).toEqual(saved);
    expect(agentForNewMessage({ defaults: { agent: null }, homes: [WORK, fakeHome()] })).toEqual(firstUsableChoice([fakeHome()]));
    expect(agentForNewMessage({ defaults: null, homes: [WORK] })).toBeNull();
    expect(agentForNewMessage(null)).toBeNull();
  });
});

describe("<devroll-agent-picker>", () => {
  async function openPicker() {
    const loaded = await loadedClient({ homes: HOMES });
    const picker = mount("devroll-agent-picker", loaded.client);
    const options = (role: string) => parts(picker, `[data-role="${role}"]`) as HTMLButtonElement[];
    const option = (role: string, value: string): HTMLButtonElement => {
      const found = options(role).find((node) => node.dataset.value === value);
      if (!found) throw new Error(`No ${role} ${value}`);
      return found;
    };
    const pressed = (role: string) => options(role).filter((node) => node.getAttribute("aria-pressed") === "true").map((node) => node.dataset.value);
    return {
      ...loaded, picker, options, option, pressed, events: recordEvents("devroll-agent-change", "devroll-manage-agents"),
      pill: part<HTMLButtonElement>(picker, "agent-pill"), label: part(picker, "agent-label"), panel: part(picker, "agent-popover"), model: part<HTMLInputElement>(picker, "model"),
    };
  }

  it("is one button that opens the panel, and closes it on Escape or a press outside", async () => {
    const { pill, label, panel } = await openPicker();
    expect(label.textContent).toBe("Choose an agent");
    expect(pill.hasAttribute("data-empty")).toBe(true);
    expect(panel.hidden).toBe(true);
    pill.click();
    expect(panel.hidden).toBe(false);
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(panel.hidden).toBe(true);
    pill.click();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    expect(panel.hidden).toBe(true);
    expect(pill.getAttribute("aria-expanded")).toBe("false");
  });

  it("groups homes by agent with account, version and what is wrong", async () => {
    const { picker, options, option, pressed } = await openPicker();
    expect(parts(picker, ".group-label").map((node) => node.textContent)).toEqual(["Claude Code", "Codex"]);
    expect(options("home-option").map((node) => [node.dataset.value, node.querySelector(".home-label")?.textContent, node.querySelector(".home-facts")?.textContent])).toEqual([
      ["claude-code|", "Claude", "dev@example.test · v2.1.0 · signed in"],
      ["claude-code|home-claude-work", "Work", "v2.1.0 · not signed in"],
      ["codex|", "Codex", "Not installed"],
      ["codex|home-codex-work", "Codex work", "v2.1.0 · signed in"],
    ]);
    expect(option("home-option", "codex|").disabled).toBe(true);
    expect(option("home-option", "claude-code|home-claude-work").querySelector(".home-facts")?.getAttribute("data-state")).toBe("bad");
    expect(pressed("home-option")).toEqual([]);
    expect(options("model-option").every((node) => node.disabled)).toBe(true);
    expect(options("permission-option").every((node) => node.disabled)).toBe(true);
  });

  it("emits the new choice when the home, model or permission changes", async () => {
    const { picker, events, option, pressed, model, label, pill } = await openPicker();
    picker.value = { ...DEFAULT_CLAUDE, model: "fake-model" };
    expect(pressed("home-option")).toEqual(["claude-code|"]);
    expect(pressed("model-option")).toEqual(["custom"]);
    expect([model.hidden, model.value]).toEqual([false, "fake-model"]);
    expect(label.textContent).toBe("Claude · fake-model");
    expect(part(picker, "warning").hidden).toBe(true);

    option("home-option", "claude-code|home-claude-work").click();
    enter(model, " other-model ");
    option("permission-option", "read-only").click();
    expect(pill.querySelector<HTMLElement>(".pill-lock")?.hidden).toBe(false);
    option("model-option", "").click();
    option("model-option", "opus").click();
    option("home-option", "codex|home-codex-work").click();
    expect(events.map(({ detail }) => (detail as { value: AgentChoice }).value)).toEqual([
      { agent: "claude-code", homeId: "home-claude-work", model: "fake-model", permission: "edit" },
      { agent: "claude-code", homeId: "home-claude-work", model: "other-model", permission: "edit" },
      { agent: "claude-code", homeId: "home-claude-work", model: "other-model", permission: "read-only" },
      { agent: "claude-code", homeId: "home-claude-work", model: null, permission: "read-only" },
      { agent: "claude-code", homeId: "home-claude-work", model: "opus", permission: "read-only" },
      { agent: "codex", homeId: "home-codex-work", model: null, permission: "read-only" },
    ]);
    expect(picker.value).toEqual({ agent: "codex", homeId: "home-codex-work", model: null, permission: "read-only" });
    expect(label.textContent).toBe("Codex work");
    expect(part(picker, "note").textContent).toBe("Reads the project but cannot change it.");
    picker.threadStarted = true;
    expect(part(picker, "note").textContent).toContain("applies to new threads only");
  });

  it("offers each agent's models, the default and a custom name", async () => {
    const { picker, options, option, pressed, model, events, label } = await openPicker();
    const offered = () => options("model-option").map((node) => node.textContent);
    picker.value = DEFAULT_CLAUDE;
    expect(offered()).toEqual(["Default", ...MODEL_SUGGESTIONS["claude-code"], "Custom…"]);
    expect(pressed("model-option")).toEqual([""]);
    expect(model.hidden).toBe(true);
    expect(label.textContent).toBe("Claude");

    option("model-option", "custom").click();
    expect(model.hidden).toBe(false);
    expect(pressed("model-option")).toEqual(["custom"]);
    expect(events).toEqual([]);
    enter(model, "fake-custom");
    expect(picker.value?.model).toBe("fake-custom");

    picker.modelSuggestions = { "claude-code": ["fake-large", "fake-small"] };
    expect(offered()).toEqual(["Default", "fake-large", "fake-small", "Custom…"]);
    picker.value = { ...DEFAULT_CLAUDE, agent: "codex", homeId: "home-codex-work" };
    expect(offered()).toEqual(["Default", "Custom…"]);
  });

  it("goes back to the default model from Custom, with and without a typed name", async () => {
    const { picker, option, pressed, model, events } = await openPicker();
    for (const choice of [DEFAULT_CLAUDE, { ...DEFAULT_CLAUDE, agent: "codex" as const, homeId: "home-codex-work" }]) {
      picker.value = choice;
      option("model-option", "custom").click();
      expect([pressed("model-option"), model.hidden]).toEqual([["custom"], false]);
      option("model-option", "").click();
      expect([pressed("model-option"), model.hidden]).toEqual([[""], true]);
      // Nothing changed, so the host hears nothing.
      expect(events).toEqual([]);

      option("model-option", "custom").click();
      enter(model, "fake-custom");
      expect(picker.value?.model).toBe("fake-custom");
      option("model-option", "").click();
      expect([pressed("model-option"), model.hidden, model.value, picker.value?.model]).toEqual([[""], true, "", null]);
      events.length = 0;
    }

    // A host that sets the same value again (the chat does on every update) does not bring "Custom" back.
    picker.value = DEFAULT_CLAUDE;
    option("model-option", "custom").click();
    option("model-option", "opus").click();
    option("model-option", "custom").click();
    option("model-option", "").click();
    picker.value = { ...DEFAULT_CLAUDE };
    expect(pressed("model-option")).toEqual([""]);
  });

  it("keeps its buttons in place when a choice changes, so a click that also commits the model field still lands", async () => {
    const { picker, option, pressed, model } = await openPicker();
    picker.value = DEFAULT_CLAUDE;
    option("model-option", "custom").click();
    const before = [option("model-option", ""), option("permission-option", "read-only"), option("home-option", "claude-code|home-claude-work")];
    // Pressing a button takes focus from the field, whose `change` re-renders before the click arrives.
    enter(model, "fake-custom");
    expect([option("model-option", ""), option("permission-option", "read-only"), option("home-option", "claude-code|home-claude-work")]).toEqual(before);
    expect(before.every((button) => button.isConnected)).toBe(true);
    before[1]?.click();
    expect(pressed("permission-option")).toEqual(["read-only"]);
    before[2]?.click();
    expect(pressed("home-option")).toEqual(["claude-code|home-claude-work"]);
    expect(option("home-option", "claude-code|home-claude-work")).toBe(before[2]);
    expect(picker.value).toEqual({ agent: "claude-code", homeId: "home-claude-work", model: "fake-custom", permission: "read-only" });
  });

  it("warns about the selected home with the probe's error", async () => {
    const { picker, pill, label } = await openPicker();
    picker.value = { ...DEFAULT_CLAUDE, homeId: "home-claude-work" };
    expect(part(picker, "warning").hidden).toBe(false);
    expect(part(picker, "warning").textContent).toBe("Work is not signed in. Run the login command in this home.");
    expect(pill.hasAttribute("data-warning")).toBe(true);
    expect(pill.getAttribute("aria-label")).toContain("Work is not signed in.");
    picker.value = { ...DEFAULT_CLAUDE, homeId: "home-removed" };
    expect(part(picker, "warning").textContent).toContain("no longer exists");
    expect(label.textContent).toBe("Claude Code · home not found");
  });

  it("asks the host for the agent homes panel, and can be disabled", async () => {
    const { picker, pill, panel, events } = await openPicker();
    picker.value = DEFAULT_CLAUDE;
    pill.click();
    part(picker, "manage-agents").click();
    expect(events.map(({ type }) => type)).toEqual(["devroll-manage-agents"]);
    expect(panel.hidden).toBe(true);
    pill.click();
    picker.disabled = true;
    expect(pill.disabled).toBe(true);
    expect(panel.hidden).toBe(true);
  });

  it("knows which changes of a thread under way start a new session", () => {
    const claude = fakeHome({ sessionKeeps: { model: true, permission: true } });
    const work = { ...WORK, sessionKeeps: { model: true, permission: true } };
    const codex = { ...CODEX_WORK, sessionKeeps: { model: true, permission: false } };
    const homes = [claude, work, codex];
    const onCodex: AgentChoice = { agent: "codex", homeId: "home-codex-work", model: null, permission: "edit" };
    expect(startsNewSession(homes, DEFAULT_CLAUDE, DEFAULT_CLAUDE)).toBe(false);
    expect(startsNewSession(homes, DEFAULT_CLAUDE, { ...DEFAULT_CLAUDE, model: "opus", permission: "read-only" })).toBe(false);
    expect(startsNewSession(homes, DEFAULT_CLAUDE, { ...DEFAULT_CLAUDE, homeId: "home-claude-work" })).toBe(true);
    expect(startsNewSession(homes, DEFAULT_CLAUDE, onCodex)).toBe(true);
    expect(startsNewSession(homes, onCodex, { ...onCodex, model: "other" })).toBe(false);
    expect(startsNewSession(homes, onCodex, { ...onCodex, permission: "read-only" })).toBe(true);
    // A daemon that does not say what its agents keep leaves the question open; another home is always a new session.
    expect(startsNewSession(HOMES, onCodex, { ...onCodex, permission: "read-only" })).toBeNull();
    expect(startsNewSession(HOMES, onCodex, DEFAULT_CLAUDE)).toBe(true);
    expect(startsNewSession([], DEFAULT_CLAUDE, { ...DEFAULT_CLAUDE, homeId: "home-gone" })).toBe(true);
  });

  it("says under a choice that it starts a new session, once the thread is under way", async () => {
    const loaded = await loadedClient({ homes: [fakeHome({ sessionKeeps: { model: true, permission: true } }), { ...CODEX_WORK, sessionKeeps: { model: true, permission: false } }] });
    const picker = mount("devroll-agent-picker", loaded.client);
    picker.value = DEFAULT_CLAUDE;
    expect([part(picker, "switch-note").hidden, part(picker, "model-note").hidden]).toEqual([true, true]);
    picker.threadStarted = true;
    expect(part(picker, "switch-note").hidden).toBe(false);
    expect(part(picker, "switch-note").textContent).toBe("Another agent starts a new session. Earlier messages will be passed along as text.");
    expect(part(picker, "switch-note").textContent).toContain(NEW_SESSION_NOTE.slice(1));
    // Claude Code goes on with its conversation after a model or permission change.
    expect(part(picker, "model-note").hidden).toBe(true);
    expect(part(picker, "note").textContent).toBe("Edits files in the project and asks before anything else.");
    picker.value = { agent: "codex", homeId: "home-codex-work", model: null, permission: "edit" };
    expect(part(picker, "note").textContent).toBe("Edits files in the project and asks before anything else. Changing it starts a new session. Earlier messages will be passed along as text.");
    picker.threadStarted = false;
    expect(part(picker, "note").textContent).toBe("Edits files in the project and asks before anything else.");
  });

  it("formats what a session used, and shows nothing before a turn reported it", async () => {
    expect([0, 950, 1000, 3649, 9999, 36_186, 999_999, 1_250_000, 12_500_000].map(formatTokens)).toEqual(["0", "950", "1k", "3.6k", "9.9k", "36k", "999k", "1.2M", "12M"]);
    expect([0, 0.004, 0.01, 1.239].map(formatCost)).toEqual(["$0.00", "under $0.01", "$0.01", "$1.24"]);
    expect(sessionSummary(null)).toEqual({ pill: null, spoken: null, rows: [] });
    const empty = { inputTokens: 0, cachedInputTokens: null, outputTokens: 0, costUsd: null };
    const at = "2026-01-05T10:00:00.000Z";
    // The model alone is worth a line, but there is nothing to put on the button yet.
    expect(sessionSummary({ model: "fake-model-1", turns: 0, lastTurn: null, total: empty, updatedAt: at })).toEqual({ pill: null, spoken: null, rows: [["Model", "fake-model-1"]] });
    const last = { inputTokens: 90_269, cachedInputTokens: 70_510, outputTokens: 242, costUsd: null };
    expect(sessionSummary({ model: null, turns: 1, lastTurn: last, total: last, updatedAt: at })).toEqual({
      pill: "90k in",
      spoken: "Last turn read 90k tokens and wrote 242",
      rows: [["Last turn", "90k in (78% cached) · 242 out"], ["This thread, 1 turn", "90k in (78% cached) · 242 out"]],
    });
    // After a turn that reported nothing, the totals stay and the button says nothing.
    expect(sessionSummary({ model: null, turns: 1, lastTurn: null, total: { ...last, cachedInputTokens: null, costUsd: 1.5 }, updatedAt: at })).toEqual({
      pill: null, spoken: null, rows: [["This thread, 1 turn", "90k in · 242 out"], ["Cost", "$1.50"]],
    });

    const { picker } = await openPicker();
    picker.session = { model: null, turns: 1, lastTurn: last, total: last, updatedAt: at };
    // Without an agent there is no session to describe.
    expect(part(picker, "usage").hidden).toBe(true);
    picker.value = DEFAULT_CLAUDE;
    expect([part(picker, "usage").hidden, part(picker, "usage").textContent]).toEqual([false, "90k in"]);
    expect(part(picker, "session").hidden).toBe(false);
  });

  it("shows an agent the daemon describes by its served name, mark and models", async () => {
    const loaded = await loadedClient({ homes: [fakeHome(), LINE_HOME, GONE_HOME], agents: [LINE] });
    const picker = mount("devroll-agent-picker", loaded.client);
    const options = (role: string) => parts(picker, `[data-role="${role}"]`) as HTMLButtonElement[];
    expect(parts(picker, ".group-label").map((node) => [node.textContent, node.querySelector("svg")?.getAttribute("data-agent") ?? null, node.querySelector("path")?.getAttribute("d") === LINE.mark?.path]))
      .toEqual([["Line Agent", "line-agent", true], ["Claude Code", "claude-code", false], ["gone-agent", null, false]]);
    const gone = options("home-option").find((node) => node.dataset.value === "gone-agent|home-gone");
    expect([gone?.disabled, gone?.querySelector(".home-facts")?.textContent]).toEqual([true, "Not available: its adapter is not loaded"]);

    options("home-option").find((node) => node.dataset.value === "line-agent|")?.click();
    expect(picker.value).toEqual({ agent: "line-agent", homeId: null, model: null, permission: "edit" });
    expect(options("model-option").map((node) => [node.dataset.value, node.textContent])).toEqual([["", "Default"], ["line-large", "Large"], ["line-small", "Small"], ["custom", "Custom…"]]);
    options("model-option").find((node) => node.dataset.value === "line-small")?.click();
    expect(picker.value).toMatchObject({ agent: "line-agent", model: "line-small" });
    expect(part<HTMLInputElement>(picker, "model").hidden).toBe(true);
    // A host that knows better still decides.
    picker.modelSuggestions = { "line-agent": ["fake-line"] };
    expect(options("model-option").map((node) => node.dataset.value)).toEqual(["", "fake-line", "custom"]);
    // An agent the daemon describes without models gets none guessed here.
    picker.value = DEFAULT_CLAUDE;
    expect(options("model-option").map((node) => node.dataset.value)).toEqual(["", ...MODEL_SUGGESTIONS["claude-code"], "custom"]);
  });

  it("offers only the permissions an agent has, and starts with one of them", async () => {
    const reader: AgentDescription = { ...LINE, permissions: ["read-only"] };
    const loaded = await loadedClient({ homes: [LINE_HOME, fakeHome()], agents: [reader] });
    const picker = mount("devroll-agent-picker", loaded.client);
    const events = recordEvents("devroll-agent-change");
    const options = (role: string) => parts(picker, `[data-role="${role}"]`) as HTMLButtonElement[];
    const offered = () => options("permission-option").map((node) => [node.dataset.value, node.getAttribute("aria-pressed")]);
    expect(firstUsableChoice([LINE_HOME, fakeHome()], [reader])).toEqual({ agent: "line-agent", homeId: null, model: null, permission: "read-only" });
    // A daemon that does not say what an agent offers is taken to offer both, with `edit` first.
    expect(firstUsableChoice([LINE_HOME])).toMatchObject({ permission: "edit" });
    expect(firstUsableChoice([LINE_HOME], [LINE])).toMatchObject({ permission: "edit" });

    // From an agent that can edit to one that cannot: the choice does not keep a permission the agent lacks.
    picker.value = DEFAULT_CLAUDE;
    expect(offered()).toEqual([["edit", "true"], ["read-only", "false"]]);
    options("home-option").find((node) => node.dataset.value === "line-agent|")?.click();
    expect(picker.value).toEqual({ agent: "line-agent", homeId: null, model: null, permission: "read-only" });
    expect(offered()).toEqual([["read-only", "true"]]);
    expect(part(picker, "note").textContent).toBe("Reads the project but cannot change it.");
    // And back: what the other agent offers is offered again, and the choice stays as it is.
    options("home-option").find((node) => node.dataset.value === "claude-code|")?.click();
    expect(picker.value).toMatchObject({ agent: "claude-code", permission: "read-only" });
    expect(offered()).toEqual([["edit", "false"], ["read-only", "true"]]);
    expect(events.map(({ detail }) => (detail as { value: AgentChoice }).value.permission)).toEqual(["read-only", "read-only"]);

    // A thread whose stored choice the agent does not offer shows what is offered, with none pressed.
    picker.value = { agent: "line-agent", homeId: null, model: null, permission: "edit" };
    expect(offered()).toEqual([["read-only", "false"]]);
  });

  it("shows how full the context is when the CLI says, with a percentage only when the window is known too", async () => {
    const last = { inputTokens: 90_269, cachedInputTokens: 70_510, outputTokens: 242, costUsd: null };
    const session = { model: null, turns: 1, lastTurn: last, total: last, updatedAt: "2026-01-05T10:00:00.000Z" };
    expect(sessionSummary({ ...session, contextTokens: 38_210, contextWindow: 200_000 })).toEqual({
      pill: "38k context · 19%",
      spoken: "The conversation is 38k tokens long, 19% of the model's context",
      rows: [["Context", "38k of 200k (19%)"], ["Last turn", "90k in (78% cached) · 242 out"], ["This thread, 1 turn", "90k in (78% cached) · 242 out"]],
    });
    expect(sessionSummary({ ...session, contextTokens: 38_210, contextWindow: null })).toMatchObject({ pill: "38k context", spoken: "The conversation is 38k tokens long", rows: [["Context", "38k tokens"], ["Last turn", expect.any(String)], ["This thread, 1 turn", expect.any(String)]] });
    // A window without a size says nothing about the conversation: the turn's own figure stays.
    for (const unsized of [{ ...session, contextTokens: null, contextWindow: 200_000 }, { ...session, contextTokens: null, contextWindow: null }, session]) {
      expect(sessionSummary(unsized)).toMatchObject({ pill: "90k in", spoken: "Last turn read 90k tokens and wrote 242" });
      expect(sessionSummary(unsized).rows.map(([name]) => name)).toEqual(["Last turn", "This thread, 1 turn"]);
    }
    expect(sessionSummary({ ...session, contextTokens: 250_000, contextWindow: 200_000 }).pill).toBe("250k context · 100%");

    const { picker } = await openPicker();
    picker.value = DEFAULT_CLAUDE;
    picker.session = { ...session, contextTokens: 38_210, contextWindow: 200_000 };
    expect(part(picker, "usage").textContent).toBe("38k context · 19%");
  });

  it("follows the client's homes", async () => {
    const { daemon, options } = await openPicker();
    daemon.data.homes = [fakeHome()];
    daemon.emit({ type: "agent-homes.updated" });
    await vi.waitFor(() => expect(options("home-option")).toHaveLength(1));
  });
});

describe("<devroll-thread-list>", () => {
  const FIRST = fakeThread({ messages: [fakeMessage({ text: "Make the\n header blue" })], anchor: CONTEXT });
  const SECOND = fakeThread({ id: "thread-0002", kind: "comment", title: "Pricing page", status: "done", updatedAt: "2026-01-02T10:00:00.000Z" });

  async function openList(handler?: Parameters<typeof loadedClient>[1]) {
    const loaded = await loadedClient({ threads: [SECOND, FIRST] }, handler ?? (() => ({ thread: FIRST })));
    const list = mount("devroll-thread-list", loaded.client);
    return { ...loaded, list, events: recordEvents("devroll-thread-selected"), rows: () => parts(list, "li") };
  }
  function statusItems(row: HTMLElement | undefined): HTMLButtonElement[] {
    return Array.from(row?.querySelectorAll<HTMLButtonElement>('[data-role="status"]') ?? []);
  }

  it("lists threads newest first with title or excerpt, status, anchor and running state", async () => {
    const { list, daemon, rows } = await openList();
    expect(rows().map((row) => [row.dataset.threadId, row.querySelector(".title")?.textContent, row.querySelector<HTMLElement>(".dot")?.dataset.status])).toEqual([
      ["thread-0001", "Make the header blue, Open", "open"],
      ["thread-0002", "Pricing page, Done", "done"],
    ]);
    expect(rows()[0]?.querySelector('[data-role="anchor"]')?.textContent).toBe("src/App.tsx:12");
    expect(rows()[1]?.querySelector('[data-role="anchor"]')).toBeNull();
    expect(rows()[0]?.querySelector("time")?.getAttribute("datetime")).toBe(FIRST.updatedAt);
    expect(has(list, "running")).toBe(false);

    daemon.emit({ type: "turn.updated", turn: fakeTurn() });
    expect(rows()[0]?.querySelector('[data-role="running"]')?.textContent).toBe("Working");
    expect(rows()[0]?.querySelector(".dot svg")).not.toBeNull();
    expect(rows()[0]?.querySelector<HTMLElement>(".dot")?.dataset.status).toBe("working");
    const before = rows()[0];
    daemon.emit({ type: "turn.delta", threadId: "thread-0001", turnId: "turn-0001", text: "streamed" });
    expect(rows()[0]).toBe(before);
  });

  it("filters by kind and status", async () => {
    const { list, rows } = await openList();
    list.filter = { statuses: ["done"] };
    expect(rows().map((row) => row.dataset.threadId)).toEqual(["thread-0002"]);
    list.filter = { kinds: ["chat"], statuses: [] };
    expect(rows().map((row) => row.dataset.threadId)).toEqual(["thread-0001"]);
    list.filter = { kinds: ["choose_variant"] };
    expect(rows()).toEqual([]);
    expect(part(list, "empty").hidden).toBe(false);
  });

  it("selects a thread, and none for a new chat", async () => {
    const { list, events, rows } = await openList();
    rows()[1]?.querySelector<HTMLElement>('[data-role="open"]')?.click();
    expect(list.selectedThreadId).toBe("thread-0002");
    expect(rows()[1]?.hasAttribute("data-selected")).toBe(true);
    expect(rows()[1]?.querySelector('[data-role="open"]')?.getAttribute("aria-current")).toBe("true");
    part(list, "new").click();
    expect(events.map(({ detail }) => detail)).toEqual([{ threadId: "thread-0002" }, { threadId: null }]);
    expect(parts(list, "li[data-selected]")).toEqual([]);
  });

  it("resolves, reopens and archives a thread from its row menu, and shows a refusal", async () => {
    const { list, daemon, rows } = await openList(({ path }) => (path.includes("thread-0002") ? errorResponse(409, "thread_claimed", "An agent holds this thread.") : { thread: { ...FIRST, status: "done" } }));
    expect(rows()[0]?.querySelector("select")).toBeNull();
    expect(statusItems(rows()[0]).map((item) => [item.dataset.value, item.textContent])).toEqual([["done", "Resolve"], ["archived", "Archive"]]);
    expect(statusItems(rows()[1]).map((item) => [item.dataset.value, item.textContent])).toEqual([["open", "Reopen"], ["archived", "Archive"]]);

    const more = rows()[0]?.querySelector<HTMLElement>('[data-role="more"]');
    const menu = rows()[0]?.querySelector<HTMLElement>('[data-role="menu"]');
    expect(menu?.hidden).toBe(true);
    more?.click();
    expect(menu?.hidden).toBe(false);
    expect(rows()[0]?.hasAttribute("data-menu-open")).toBe(true);
    menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(list.shadowRoot?.activeElement?.textContent).toBe("Archive");

    statusItems(rows()[0])[0]?.click();
    expect(daemon.calls).toEqual([{ method: "POST", path: "/threads/thread-0001/status", json: { status: "done" }, form: undefined }]);
    await vi.waitFor(() => expect(statusItems(rows()[0])[0]?.textContent).toBe("Reopen"));

    statusItems(rows()[1])[0]?.click();
    await vi.waitFor(() => expect(part(list, "error").textContent).toBe("An agent holds this thread."));
  });

  it("identifies a Designplane resolve as coming from the user", async () => {
    const { list, daemon, rows } = await openList(() => ({ thread: { ...FIRST, status: "done" } }));
    list.agentRouting = true;
    statusItems(rows()[0])[0]?.click();
    expect(daemon.calls).toEqual([{ method: "POST", path: "/threads/thread-0001/status", json: { status: "done", author: "user" }, form: undefined }]);
    await vi.waitFor(() => expect(statusItems(rows()[0])[0]?.textContent).toBe("Reopen"));
  });

  it("shows who has each thread and updates the badge after a move", async () => {
    const reply = fakeMessage({ author: { kind: "agent", name: "Design agent" } });
    const outside = { ...FIRST, recipient: "outside" as const, messages: [...FIRST.messages, reply] };
    const { client, daemon } = await loadedClient({ threads: [outside], defaults: { agent: DEFAULT_CLAUDE } });
    const list = mount("devroll-thread-list", client);
    expect(has(list, "agent-badge")).toBe(false);
    list.agentRouting = true;
    expect([part(list, "agent-badge").dataset.side, part(list, "agent-badge").textContent]).toEqual(["outside", "Design agent"]);

    daemon.emit({ type: "thread.updated", thread: { ...outside, recipient: "built-in", status: "working" } });
    expect([part(list, "agent-badge").dataset.side, part(list, "agent-badge").textContent]).toEqual(["built-in", "Claude Code"]);
    expect(part(list, "running").textContent).toBe("Working");
  });

  it("tells the host which thread the pointer is on", async () => {
    const { rows } = await openList();
    const events = recordEvents("devroll-thread-hovered");
    rows()[1]?.dispatchEvent(new Event("pointerenter"));
    rows()[1]?.dispatchEvent(new Event("pointerleave"));
    expect(events.map(({ detail }) => detail)).toEqual([{ threadId: "thread-0002" }, { threadId: null }]);
    expect(threadTitle(SECOND)).toBe("Pricing page");
  });

  it("deletes a thread only after confirming", async () => {
    const { list, daemon, events, rows } = await openList(() => ({}));
    list.selectedThreadId = "thread-0001";
    rows()[0]?.querySelector<HTMLElement>('[data-role="delete"]')?.click();
    expect(daemon.calls).toEqual([]);
    part(list, "delete-cancel").click();
    expect(has(list, "delete-confirm")).toBe(false);

    rows()[0]?.querySelector<HTMLElement>('[data-role="delete"]')?.click();
    part(list, "delete-confirm").click();
    expect(daemon.lines()).toEqual(["DELETE /threads/thread-0001"]);
    await vi.waitFor(() => expect(rows().map((row) => row.dataset.threadId)).toEqual(["thread-0002"]));
    await vi.waitFor(() => expect(events.map(({ detail }) => detail)).toEqual([{ threadId: null }]));
  });
});

describe("<devroll-agent-homes>", () => {
  async function openHomes(handler?: Parameters<typeof loadedClient>[1]) {
    const loaded = await loadedClient({ homes: HOMES }, handler);
    const panel = mount("devroll-agent-homes", loaded.client);
    const row = (homeId: string): HTMLElement => {
      const found = parts(panel, `li[data-home-id="${homeId}"]`)[0];
      if (!found) throw new Error(`No row for ${homeId}`);
      return found;
    };
    return { ...loaded, panel, row };
  }

  it("lists each home with what the daemon found there", async () => {
    const { panel, row } = await openHomes();
    expect(parts(panel, "li").map((item) => item.dataset.homeId)).toEqual(HOMES.map(({ id }) => id));
    expect(row("home-claude").textContent).toContain("CLI default");
    expect(row("home-claude").textContent).toContain("Version 2.1.0");
    expect(row("home-claude").textContent).toContain("Signed in as dev@example.test");
    expect(row("home-claude").textContent).toContain("Tools registered");
    expect(parts(panel, "section").map((section) => [section.dataset.agent, section.querySelector("h3")?.textContent, section.querySelectorAll("li").length])).toEqual([
      ["claude-code", "Claude Code2 homes", 2], ["codex", "Codex2 homes", 2],
    ]);
    expect(row("home-claude").querySelector<HTMLElement>('[data-role="signed-in"]')?.dataset.state).toBe("good");
    expect(row("home-claude-work").querySelector<HTMLElement>('[data-role="signed-in"]')?.dataset.state).toBe("bad");
    expect(row("home-codex").querySelector<HTMLElement>('[data-role="signed-in"]')?.dataset.state).toBe("unknown");
    expect(panel.shadowRoot?.querySelector('section[data-agent="codex"] h3 svg')?.getAttribute("data-agent")).toBe("codex");
    expect(row("home-claude-work").textContent).toContain("/fake/homes/claude-work");
    expect(row("home-claude-work").textContent).toContain("Not signed in");
    expect(row("home-claude-work").querySelector('[data-role="home-error"]')?.textContent).toBe("Run the login command in this home.");
    expect(row("home-codex").textContent).toContain("Not installed");
    expect(row("home-codex").textContent).toContain("Sign-in unknown");
    expect(row("home-codex-work").textContent).toContain("Tools not registered");
  });

  it("says what to run for a home that is not signed in or not installed", async () => {
    const { row } = await openHomes();
    const command = (homeId: string) => row(homeId).querySelector('[data-role="help"] [data-role="command"]')?.textContent;
    expect(command("home-claude-work")).toBe("CLAUDE_CONFIG_DIR='/fake/homes/claude-work' claude /login");
    expect(command("home-codex")).toBe("npm install -g @openai/codex");
    expect(row("home-claude").querySelector('[data-role="help"]')).toBeNull();
    expect(signInCommand({ agent: "codex", directory: "/fake/it's here" })).toBe("CODEX_HOME='/fake/it'\\''s here' codex login");
    expect(signInCommand({ agent: "claude-code", directory: null })).toBe("claude /login");
    expect(row("home-codex-work").querySelector('[data-role="tools-help"]')?.textContent).toContain("adds one MCP server entry");
  });

  it("marks the home new threads use and makes another one the default", async () => {
    const loaded = await loadedClient({ homes: HOMES, defaults: { agent: { ...DEFAULT_CLAUDE, model: "fake-model", permission: "read-only" } } }, ({ json }) => json);
    const panel = mount("devroll-agent-homes", loaded.client);
    const marked = () => parts(panel, "li[data-default]").map((item) => item.dataset.homeId);
    expect(marked()).toEqual(["home-claude"]);
    expect(parts(panel, '[data-role="make-default"]').map((button) => button.closest("li")?.dataset.homeId)).toEqual(["home-codex-work"]);
    part(panel, "make-default").click();
    expect(loaded.daemon.calls[0]).toEqual({ method: "POST", path: "/defaults", json: { agent: { agent: "codex", homeId: "home-codex-work", model: null, permission: "read-only" } }, form: undefined });
    await vi.waitFor(() => expect(marked()).toEqual(["home-codex-work"]));
  });

  it("offers Remove for added homes only, and Register where the MCP server is missing", async () => {
    const { panel, row, daemon } = await openHomes();
    const withRole = (role: string) => parts(panel, "li").filter((item) => item.querySelector(`[data-role="${role}"]`)).map((item) => item.dataset.homeId);
    expect(withRole("remove")).toEqual(["home-claude-work", "home-codex-work"]);
    expect(withRole("register-mcp")).toEqual(["home-codex-work"]);

    row("home-codex-work").querySelector<HTMLElement>('[data-role="register-mcp"]')?.click();
    await vi.waitFor(() => expect(daemon.lines()).toEqual(["POST /agent-homes/home-codex-work/register-mcp", "GET /agent-homes"]));
    await vi.waitFor(() => expect(part<HTMLButtonElement>(panel, "refresh").disabled).toBe(false));
    row("home-claude-work").querySelector<HTMLElement>('[data-role="remove"]')?.click();
    expect(daemon.lines()).toHaveLength(2);
    expect(row("home-claude-work").textContent).toContain("The folder and its sign-in stay on disk.");
    part(panel, "remove-cancel").click();
    expect(has(panel, "remove-confirm")).toBe(false);
    row("home-claude-work").querySelector<HTMLElement>('[data-role="remove"]')?.click();
    part(panel, "remove-confirm").click();
    await vi.waitFor(() => expect(daemon.lines().slice(2)).toEqual(["DELETE /agent-homes/home-claude-work", "GET /agent-homes"]));
  });

  it("takes names, commands and the kinds a home can be added for from what the daemon describes", async () => {
    const loaded = await loadedClient({ homes: [fakeHome(), LINE_HOME, LINE_OLD, LINE_OUT, { ...LINE_HOME, id: "home-line-missing", label: "Line missing", installed: false, version: null }, GONE_HOME], agents: [LINE] });
    const panel = mount("devroll-agent-homes", loaded.client);
    const row = (homeId: string) => parts(panel, `li[data-home-id="${homeId}"]`)[0] as HTMLElement;
    const command = (homeId: string) => row(homeId).querySelector('[data-role="help"] [data-role="command"]')?.textContent;
    expect(parts(panel, "section").map((section) => [section.dataset.agent, section.querySelector("h3")?.textContent])).toEqual([
      ["line-agent", "Line Agent4 homes"], ["claude-code", "Claude Code1 home"], ["gone-agent", "gone-agent1 home"],
    ]);
    expect(panel.shadowRoot?.querySelector('section[data-agent="line-agent"] h3 path')?.getAttribute("d")).toBe(LINE.mark?.path);
    expect(row("default-line-agent").querySelector(".directory")?.getAttribute("title")).toBe("The home the CLI uses when LINEAGENT_HOME is not set");
    expect(command("home-line-missing")).toBe("npm install -g lineagent");
    expect(command("home-line-old")).toBe("lineagent update");
    expect(command("home-line-out")).toBe("LINEAGENT_HOME='/fake/homes/line-out' lineagent login");
    expect(signInCommand({ agent: "line-agent", directory: "/fake/home" })).toBeNull();
    expect(signInCommand({ agent: "line-agent", directory: null }, LINE)).toBe("lineagent login");

    // A home of an agent the daemon no longer runs is listed with the reason, and nothing to run.
    expect(row("home-gone").querySelector<HTMLElement>('[data-role="installed"]')?.textContent).toBe("Adapter not loaded");
    expect(row("home-gone").querySelector('[data-role="home-error"]')?.textContent).toBe("No adapter for gone-agent is loaded in this daemon.");
    expect(row("home-gone").querySelector('[data-role="help"]')).toBeNull();
    expect(row("home-gone").querySelector('[data-role="signed-in"]')).toBeNull();

    part(panel, "add-open").click();
    const kinds = () => parts(panel, '[data-role="add-agent-option"]').map((button) => [button.dataset.value, button.textContent, button.getAttribute("aria-pressed")]);
    expect(kinds()).toEqual([["line-agent", "Line Agent", "true"]]);
    expect(part(panel, "add-hint").textContent).toContain("Line Agent keeps its settings and sign-in in, the one you would set as LINEAGENT_HOME.");
    expect(part<HTMLInputElement>(panel, "add-directory").placeholder).toBe("/Users/you/.lineagent-work");
    enter(part<HTMLInputElement>(panel, "add-label"), "Work");
    enter(part<HTMLInputElement>(panel, "add-directory"), "/fake/homes/line-work");
    submit(part(panel, "add-form"));
    expect(loaded.daemon.calls[0]).toMatchObject({ method: "POST", path: "/agent-homes", json: { agent: "line-agent", label: "Work", directory: "/fake/homes/line-work" } });
  });

  it("adds a home from the form and clears it", async () => {
    const { panel, daemon } = await openHomes();
    expect(part(panel, "add-form").hidden).toBe(true);
    part(panel, "add-open").click();
    expect(part(panel, "add-form").hidden).toBe(false);
    expect(part(panel, "add-hint").textContent).toContain("CLAUDE_CONFIG_DIR");
    parts(panel, '[data-role="add-agent-option"]').find((button) => button.dataset.value === "codex")?.click();
    expect(part(panel, "add-hint").textContent).toContain("CODEX_HOME");
    enter(part<HTMLInputElement>(panel, "add-label"), " Personal ");
    enter(part<HTMLInputElement>(panel, "add-directory"), "/fake/homes/codex-personal");
    daemon.data.homes = [...HOMES, fakeHome({ id: "home-codex-personal", agent: "codex", label: "Personal", directory: "/fake/homes/codex-personal" })];
    submit(part(panel, "add-form"));
    expect(daemon.calls[0]).toEqual({ method: "POST", path: "/agent-homes", json: { agent: "codex", label: "Personal", directory: "/fake/homes/codex-personal" }, form: undefined });
    await vi.waitFor(() => expect(parts(panel, "li")).toHaveLength(5));
    expect(part<HTMLInputElement>(panel, "add-label").value).toBe("");
    expect(part<HTMLInputElement>(panel, "add-directory").value).toBe("");
    expect(part(panel, "add-form").hidden).toBe(true);
  });

  it("refuses a relative directory without calling the daemon, and shows the daemon's refusal", async () => {
    const { panel, daemon } = await openHomes(() => errorResponse(400, "invalid_home", "That directory does not exist."));
    enter(part<HTMLInputElement>(panel, "add-label"), "Personal");
    enter(part<HTMLInputElement>(panel, "add-directory"), "homes/codex");
    submit(part(panel, "add-form"));
    expect(part(panel, "error").hidden).toBe(false);
    expect(part(panel, "error").textContent).toContain("absolute directory");
    expect(daemon.calls).toEqual([]);

    enter(part<HTMLInputElement>(panel, "add-directory"), "/fake/homes/missing");
    submit(part(panel, "add-form"));
    await vi.waitFor(() => expect(part(panel, "error").textContent).toBe("That directory does not exist."));
    expect(part<HTMLInputElement>(panel, "add-directory").value).toBe("/fake/homes/missing");
  });

  it("renames a home", async () => {
    const { panel, row, daemon } = await openHomes();
    row("home-claude-work").querySelector<HTMLElement>('[data-role="rename"]')?.click();
    const input = part<HTMLInputElement>(panel, "rename-input");
    expect(input.value).toBe("Work");
    part(panel, "rename-cancel").click();
    expect(has(panel, "rename-input")).toBe(false);

    row("home-claude-work").querySelector<HTMLElement>('[data-role="rename"]')?.click();
    enter(part<HTMLInputElement>(panel, "rename-input"), "Day job");
    submit(part(panel, "rename-form"));
    expect(daemon.calls[0]).toEqual({ method: "POST", path: "/agent-homes/home-claude-work", json: { label: "Day job" }, form: undefined });
    await vi.waitFor(() => expect(has(panel, "rename-input")).toBe(false));
  });

  it("re-reads the homes on Refresh", async () => {
    const { panel, daemon } = await openHomes();
    daemon.data.homes = [fakeHome()];
    part(panel, "refresh").click();
    expect(daemon.lines()).toEqual(["GET /agent-homes?refresh=1"]);
    await vi.waitFor(() => expect(parts(panel, "li")).toHaveLength(1));
  });
});
