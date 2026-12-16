// @vitest-environment jsdom
import { createDevControlsRegistry, installControlsApi, normalizeDevControlsConfig, type DevControlsRegistry } from "@iterbar/controls";
import { SCHEMA_VERSION, type ControlsRequest, type PageMessage } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineIterbarBar, type IterbarBarElement } from "../element.js";
import { AgentRuns, RECENT_AGENT_RUNS } from "./agent-runs.js";
import { DevSheet } from "./dev-sheet.js";

const PAGE_API = "__ITERBAR__";
const TOKEN = "a".repeat(64);
const DAEMON_URL = "http://127.0.0.1:4555";

/** A tick for the registry's promises and the sheet's reactions to settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A page with a registry holding an action, a select and a toggle; `calls` records every handler call. */
function page() {
  const registry = createDevControlsRegistry({ now: () => 0, config: () => normalizeDevControlsConfig({ presets: [{ id: "empty", label: "Empty", steps: [] }] }) });
  const calls: [string, unknown][] = [];
  registry.register({ id: "seed", label: "Seed inbox", group: "Data", kind: "action" }, (input) => {
    calls.push(["seed", input]);
    return { created: 3 };
  });
  registry.register({ id: "theme", label: "Theme", group: "Look", kind: "select", options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }], initial: "light" }, (value) => {
    calls.push(["theme", value]);
  });
  registry.register({ id: "boom", label: "Fail", group: "Data", kind: "action" }, () => {
    calls.push(["boom", undefined]);
    throw new Error("test failure");
  });
  const pageApi = { schemaVersion: 2, getSnapshot: () => ({ schemaVersion: 2, slots: [], warnings: [] }), select: () => {}, subscribe: () => () => {} };
  installControlsApi(registry, pageApi);
  (window as unknown as Record<string, unknown>)[PAGE_API] = pageApi;
  return { registry, calls };
}

/** A fake daemon connection: what the page sent, and requests made for its current registration. */
function daemonLink() {
  const sent: PageMessage[] = [];
  let requests = 0;
  const hello = () => sent.filter((message) => message.type === "controls.page").at(-1)!;
  const request = (op: ControlsRequest["op"], extra: Partial<ControlsRequest> = {}): ControlsRequest => {
    const { pageId, pageUrl } = hello() as Extract<PageMessage, { type: "controls.page" }>;
    return { schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId: `cq_test_${++requests}`, pageId, pageUrl, op, ...extra };
  };
  const answer = (requestId: string) => sent.find((message) => message.type === "controls.response" && message.requestId === requestId) as
    Extract<PageMessage, { type: "controls.response" }> | undefined;
  return { sent, hello, request, answer };
}

describe("AgentRuns", () => {
  let registry: DevControlsRegistry;
  let calls: [string, unknown][];
  let link: ReturnType<typeof daemonLink>;
  let runs: AgentRuns;
  let url: string | null;

  beforeEach(() => {
    ({ registry, calls } = page());
    link = daemonLink();
    url = "http://localhost:3000/inbox";
    runs = new AgentRuns({ send: (message) => (link.sent.push(message), true), pageUrl: () => url, now: () => Date.UTC(2026, 11, 17, 9) });
    runs.connected();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[PAGE_API];
  });

  async function ask(op: ControlsRequest["op"], extra: Partial<ControlsRequest> = {}) {
    const request = link.request(op, extra);
    await runs.handle(request);
    return link.answer(request.requestId)!;
  }

  it("says hello once per connection and page URL, and only once the page has controls", () => {
    expect(link.sent).toEqual([{ schemaVersion: SCHEMA_VERSION, type: "controls.page", pageUrl: "http://localhost:3000/inbox", pageId: expect.stringMatching(/^pg_[0-9a-f]{24}$/) }]);
    runs.announce();
    expect(link.sent).toHaveLength(1);
    url = "http://localhost:3000/settings";
    runs.announce();
    expect(link.sent).toHaveLength(2);
    expect(link.hello()).toMatchObject({ pageUrl: "http://localhost:3000/settings" });
    expect((link.sent[1] as { pageId: string }).pageId).not.toBe((link.sent[0] as { pageId: string }).pageId);
    runs.connected();
    expect(link.sent).toHaveLength(3);

    delete (window as unknown as Record<string, unknown>)[PAGE_API];
    runs.connected();
    expect(link.sent).toHaveLength(3);
  });

  it("runs a request through the registry and answers with its result and the control's state", async () => {
    const response = await ask("run", { controlId: "seed", input: { count: 3 }, agent: "test-agent" });
    expect(calls).toEqual([["seed", { count: 3 }]]);
    expect(response).toEqual({
      schemaVersion: SCHEMA_VERSION, type: "controls.response", requestId: expect.any(String),
      result: { ok: true, input: { count: 3 }, result: { created: 3 }, state: null },
    });
    const select = await ask("run", { controlId: "theme", input: "dark", agent: "test-agent" });
    expect(select.result).toEqual({ ok: true, input: "dark", state: "dark" });
    expect(registry.state("theme")).toBe("dark");
  });

  it("answers a handler's failure as a failed run", async () => {
    const response = await ask("run", { controlId: "boom", agent: "test-agent" });
    expect(response.result).toEqual({ ok: false, error: "test failure", state: null });
    expect(runs.runs[0]).toMatchObject({ controlId: "boom", ok: false, text: "test failure" });
  });

  it("answers an unknown id with unknown_control without calling any handler", async () => {
    const response = await ask("run", { controlId: "missing", agent: "test-agent" });
    expect(response.error).toEqual({ code: "unknown_control", message: expect.stringContaining("missing") });
    expect(response.result).toBeUndefined();
    expect(calls).toEqual([]);
    expect((await ask("state", { controlId: "missing" })).error).toMatchObject({ code: "unknown_control" });
  });

  it("passes on the registry's refusal of input without calling the handler", async () => {
    const response = await ask("run", { controlId: "theme", input: "sepia", agent: "test-agent" });
    expect(response.error).toMatchObject({ code: "invalid_option" });
    expect(calls).toEqual([]);
    expect(runs.runs[0]).toMatchObject({ controlId: "theme", ok: false, seq: null });
  });

  it("refuses a request made for an earlier registration or URL without calling any handler", async () => {
    const stale = link.request("run", { controlId: "seed" });
    url = "http://localhost:3000/settings";
    await runs.handle(stale);
    expect(link.answer(stale.requestId)!.error).toMatchObject({ code: "page_changed" });
    runs.announce();
    await runs.handle(stale);
    expect(link.sent.filter((message) => message.type === "controls.response").at(-1)).toMatchObject({ error: { code: "page_changed" } });
    runs.disconnected();
    expect((await ask("list")).error).toMatchObject({ code: "page_changed" });
    expect(calls).toEqual([]);
  });

  it("answers a state request from the registry, for one control or all", async () => {
    await registry.run("theme", "dark");
    expect((await ask("state", { controlId: "theme" })).result).toEqual({ states: [{ id: "theme", state: "dark" }] });
    expect((await ask("state")).result).toEqual({ states: [{ id: "seed", state: null }, { id: "theme", state: "dark" }, { id: "boom", state: null }] });
    expect(calls).toEqual([["theme", "dark"]]);
  });

  it("answers a list request with the controls, groups and presets", async () => {
    expect((await ask("list")).result).toEqual({
      controls: [
        { id: "seed", label: "Seed inbox", group: "Data", kind: "action", state: null },
        { id: "theme", label: "Theme", group: "Look", kind: "select", options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }], state: "light" },
        { id: "boom", label: "Fail", group: "Data", kind: "action", state: null },
      ],
      groups: ["Data", "Look"],
      presets: [{ id: "empty", label: "Empty" }],
    });
  });

  it("marks a control the agent just ran, and the sheet lists the recent agent runs", async () => {
    const runsSeen: string[] = [];
    // eslint-disable-next-line prefer-const
    let shared: DevSheet;
    runs = new AgentRuns({ send: (message) => (link.sent.push(message), true), pageUrl: () => url, onRun: (run) => {
      runsSeen.push(run.controlId);
      shared.refresh();
    } });
    shared = new DevSheet({ onChange: () => {}, agentRuns: runs });
    document.body.append(shared.element);
    shared.attach();
    runs.connected();

    await ask("run", { controlId: "seed", agent: "test-agent" });
    await settle();
    const mark = (id: string) => shared.element.querySelector<HTMLElement>(`[data-control="${id}"] [data-role=control-agent]`)!;
    expect(runsSeen).toEqual(["seed"]);
    expect(mark("seed").hidden).toBe(false);
    expect(mark("seed").textContent).toBe("Run by test-agent");
    expect(mark("theme").hidden).toBe(true);
    const list = () => [...shared.element.querySelectorAll<HTMLElement>("[data-role=agent-run]")];
    expect(shared.element.querySelector<HTMLElement>("[data-role=agent-runs]")!.hidden).toBe(false);
    expect(list().map((item) => [item.dataset.control, item.querySelector("[data-role=agent-run-by]")!.textContent!.trim(), item.dataset.ok]))
      .toEqual([["seed", "Run by test-agent", "true"]]);

    // An agent with no name is named generically; the newest run comes first.
    await ask("run", { controlId: "theme", input: "dark", agent: null });
    shared.refresh();
    expect(mark("theme").textContent).toBe("Run by an agent");
    expect(list().map((item) => item.dataset.control)).toEqual(["theme", "seed"]);

    // A run from the page itself takes the control's latest run, so the mark goes.
    shared.element.querySelector<HTMLButtonElement>('[data-control="seed"] [data-role=control-run]')!.click();
    await settle();
    expect(mark("seed").hidden).toBe(true);
    expect(mark("theme").hidden).toBe(false);

    for (let index = 0; index < RECENT_AGENT_RUNS + 2; index += 1) await ask("run", { controlId: "seed", agent: "test-agent" });
    expect(list()).toHaveLength(RECENT_AGENT_RUNS);
    shared.detach();
  });
});

/** A WebSocket the test opens and feeds by hand, recording what the page sends. */
class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  readonly sent: unknown[] = [];
  constructor(readonly url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.dispatchEvent(new Event("close"));
  }
  open(): void {
    this.dispatchEvent(new Event("open"));
  }
  receive(message: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}

describe("the bar's daemon connection", () => {
  beforeAll(() => {
    defineIterbarBar();
  });

  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", (url: string) => Promise.resolve(new Response(
      new URL(url).pathname === "/feedback" ? JSON.stringify({ schemaVersion: SCHEMA_VERSION, items: [] }) : "{}",
      { status: 200, headers: { "content-type": "application/json" } },
    )));
  });

  afterEach(() => {
    document.body.replaceChildren();
    delete (window as unknown as Record<string, unknown>)[PAGE_API];
    vi.unstubAllGlobals();
  });

  it("registers the page, answers a relayed run, and marks it in the Dev sheet", async () => {
    const { calls } = page();
    const bar = document.createElement("iterbar-bar") as IterbarBarElement;
    bar.setAttribute("daemon-url", DAEMON_URL);
    bar.setAttribute("token", TOKEN);
    document.body.append(bar);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    await settle();
    const hello = socket.sent.find((message) => (message as { type: string }).type === "controls.page") as { pageId: string; pageUrl: string };
    expect(hello).toMatchObject({ pageUrl: "http://localhost:3000/" });

    socket.receive({
      schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId: "cq_test_1", pageId: hello.pageId, pageUrl: hello.pageUrl,
      op: "run", controlId: "seed", agent: "test-agent",
    });
    await settle();
    await settle();
    expect(calls).toEqual([["seed", undefined]]);
    expect(socket.sent.at(-1)).toEqual({
      schemaVersion: SCHEMA_VERSION, type: "controls.response", requestId: "cq_test_1", result: { ok: true, result: { created: 3 }, state: null },
    });
    const root = bar.shadowRoot!;
    expect(root.querySelector<HTMLElement>('[data-control="seed"] [data-role=control-agent]')!.textContent).toBe("Run by test-agent");
    expect(root.querySelectorAll("[data-role=agent-run]")).toHaveLength(1);

    // A reconnect registers the page again; a request for the old registration runs nothing.
    socket.close();
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBe(2), { timeout: 3000 });
    const next = FakeSocket.instances.at(-1)!;
    next.open();
    await settle();
    expect(next.sent.some((message) => (message as { type: string }).type === "controls.page")).toBe(true);
    next.receive({
      schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId: "cq_test_2", pageId: hello.pageId, pageUrl: hello.pageUrl,
      op: "run", controlId: "seed",
    });
    await settle();
    expect(next.sent.at(-1)).toMatchObject({ requestId: "cq_test_2", error: { code: "page_changed" } });
    expect(calls).toHaveLength(1);
  });
});
