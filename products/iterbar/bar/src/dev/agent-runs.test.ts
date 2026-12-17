// @vitest-environment jsdom
import { createDevControlsRegistry, installControlsApi, normalizeDevControlsConfig, type DevControlsRegistry } from "@iterbar/controls";
import { SCHEMA_VERSION, type ControlsRequest, type PageMessage } from "@iterbar/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineIterbarBar, type IterbarBarElement } from "../element.js";
import { AgentRuns, HELLO_HOLD_MS, RECENT_AGENT_RUNS } from "./agent-runs.js";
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

  it("tells an agent's runs from the owner's by action log seq, for a comment's dev state", async () => {
    const owner = await registry.run("theme", "dark");
    await ask("run", { controlId: "seed", input: { count: 1 }, agent: "test-agent" });
    const agentRun = registry.log().at(-1)!;
    expect(runs.ranByAgent(agentRun.seq)).toBe(true);
    expect(runs.ranByAgent(owner.seq)).toBe(false);
    // A refused request never reached a handler, so it marks no seq.
    await ask("run", { controlId: "theme", input: "sepia", agent: "test-agent" });
    expect(registry.log().filter(({ seq }) => runs.ranByAgent(seq))).toEqual([agentRun]);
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

  it("holds a new hello until a run whose handler changed the URL has answered, so the daemon takes the answer", async () => {
    registry.register({ id: "route", label: "Go to settings", group: "Data", kind: "action" }, () => {
      url = "http://localhost:3000/settings";
      runs.announce();
      return "moved";
    });
    const response = await ask("run", { controlId: "route", agent: "test-agent" });
    expect(response.result).toMatchObject({ ok: true, result: "moved" });
    const order = link.sent.map((message) => message.type);
    expect(order.slice(-2)).toEqual(["controls.response", "controls.page"]);
    expect(link.hello()).toMatchObject({ pageUrl: "http://localhost:3000/settings" });
  });

  it("refuses an agent run queued behind one that navigated, before its handler is called", async () => {
    let release!: () => void;
    registry.register({ id: "slow", label: "Slow", group: "Data", kind: "action" }, () => new Promise<void>((resolve) => {
      release = () => {
        url = "http://localhost:3000/settings";
        resolve();
      };
    }));
    const first = link.request("run", { controlId: "slow" });
    const second = link.request("run", { controlId: "slow" });
    const answered = Promise.all([runs.handle(first), runs.handle(second)]);
    await settle();
    release();
    await answered;
    expect(link.answer(first.requestId)!.result).toMatchObject({ ok: true });
    expect(link.answer(second.requestId)!.error).toMatchObject({ code: "page_changed" });
    expect(registry.log().filter((run) => run.id === "slow")).toHaveLength(1);
  });

  it("waits for a stuck run at most a while before registering after a navigation, and not at all after a reconnect", async () => {
    vi.useFakeTimers();
    try {
      registry.register({ id: "stuck", label: "Stuck", group: "Data", kind: "action" }, () => new Promise<void>(() => {}));
      void runs.handle(link.request("run", { controlId: "stuck" }));
      await vi.advanceTimersByTimeAsync(0);
      const hellos = () => link.sent.filter((message) => message.type === "controls.page").length;
      url = "http://localhost:3000/settings";
      runs.announce();
      expect(hellos()).toBe(1);
      // Meanwhile the page that moved runs nothing.
      expect((await ask("run", { controlId: "seed" })).error).toMatchObject({ code: "page_changed" });
      await vi.advanceTimersByTimeAsync(HELLO_HOLD_MS);
      expect(hellos()).toBe(2);
      expect(link.hello()).toMatchObject({ pageUrl: "http://localhost:3000/settings" });

      void runs.handle(link.request("run", { controlId: "stuck" }));
      await vi.advanceTimersByTimeAsync(0);
      runs.disconnected();
      runs.connected();
      expect(hellos()).toBe(3);
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a run queued behind a stuck one once the daemon has given up, and never holds a new registration", async () => {
    vi.useFakeTimers();
    try {
      let stuckCalls = 0;
      registry.register({ id: "hang", label: "Hang", group: "Data", kind: "action" }, () => {
        stuckCalls += 1;
        return stuckCalls === 1 ? new Promise<void>(() => {}) : "ran";
      });
      void runs.handle(link.request("run", { controlId: "hang" }));
      await vi.advanceTimersByTimeAsync(0);
      const queued = link.request("run", { controlId: "hang" });
      const answered = runs.handle(queued);
      await vi.advanceTimersByTimeAsync(HELLO_HOLD_MS);
      await answered;
      expect(link.answer(queued.requestId)!.error).toMatchObject({ code: "control_busy" });
      expect(stuckCalls).toBe(1);

      runs.disconnected();
      runs.connected();
      const fresh = link.request("run", { controlId: "hang" });
      await runs.handle(fresh);
      expect(link.answer(fresh.requestId)!.result).toMatchObject({ ok: true, result: "ran" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers again after the page moved away and back while a run held the hello", async () => {
    let release!: () => void;
    registry.register({ id: "slow", label: "Slow", group: "Data", kind: "action" }, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const first = link.request("run", { controlId: "slow" });
    const answered = runs.handle(first);
    await settle();
    const before = link.hello() as { pageId: string };
    url = "http://localhost:3000/settings";
    runs.announce();
    url = "http://localhost:3000/inbox";
    runs.announce();
    // Back at the first URL, a request for the first visit's registration still runs nothing.
    const stale = link.request("run", { controlId: "seed" });
    await runs.handle(stale);
    expect(link.answer(stale.requestId)!.error).toMatchObject({ code: "page_changed" });
    release();
    await answered;
    expect((link.hello() as { pageId: string }).pageId).not.toBe(before.pageId);
    expect((await ask("run", { controlId: "seed" })).result).toMatchObject({ ok: true });
    expect(calls).toEqual([["seed", undefined]]);
  });

  it("registers anew when only the fragment changes, and never for a page left without controls", async () => {
    let href = "http://localhost:3000/#/inbox";
    const sent: PageMessage[] = [];
    const hashRuns = new AgentRuns({ send: (message) => (sent.push(message), true), pageUrl: () => "http://localhost:3000/", location: () => href });
    hashRuns.connected();
    href = "http://localhost:3000/#/settings";
    hashRuns.announce();
    const hellos = sent.filter((message) => message.type === "controls.page") as { pageId: string }[];
    expect(hellos).toHaveLength(2);
    expect(hellos[0]!.pageId).not.toBe(hellos[1]!.pageId);

    const empty = createDevControlsRegistry({ now: () => 0 });
    const pageApi = { schemaVersion: 2, getSnapshot: () => ({ schemaVersion: 2, slots: [], warnings: [] }), select: () => {}, subscribe: () => () => {} };
    installControlsApi(empty, pageApi);
    (window as unknown as Record<string, unknown>)[PAGE_API] = pageApi;
    const before = link.sent.length;
    runs.connected();
    expect(link.sent).toHaveLength(before);
  });

  it("keeps answers within what the daemon takes", async () => {
    registry.register({ id: "big", label: "Big", group: "Data", kind: "action" }, () => "x".repeat(20_000));
    expect((await ask("run", { controlId: "big" })).result).toMatchObject({ ok: true, result: { "iterbar.truncated": true, bytes: 20_002 } });
    expect(runs.runs[0]!.text.length).toBeLessThanOrEqual(200);
  });

  it("leaves out of the list a configured preset or group the daemon's list cannot carry", async () => {
    const long = "L".repeat(201);
    const wide = createDevControlsRegistry({ now: () => 0, config: () => normalizeDevControlsConfig({
      presets: [{ id: "ok", label: "Fine", steps: [] }, { id: "long", label: long, steps: [] }], groups: [long, "Data"],
    }) });
    wide.register({ id: "seed", label: "Seed", group: "Data", kind: "action" }, () => {});
    const pageApi = { schemaVersion: 2, getSnapshot: () => ({ schemaVersion: 2, slots: [], warnings: [] }), select: () => {}, subscribe: () => () => {} };
    installControlsApi(wide, pageApi);
    (window as unknown as Record<string, unknown>)[PAGE_API] = pageApi;
    const listed = (await ask("list")).result as { presets: unknown[]; groups: string[] };
    expect(listed.presets).toEqual([{ id: "ok", label: "Fine" }]);
    expect(listed.groups).toEqual(["Data"]);
  });

  it("carries number and date bounds in the list", async () => {
    registry.register({ id: "latency", label: "Latency", group: "Data", kind: "number", options: { min: 0, max: 900, step: 50, unit: "ms" } }, () => {});
    registry.register({ id: "due", label: "Due", group: "Data", kind: "date", options: { min: "2026-01-01" } }, () => {});
    const { controls } = (await ask("list")).result as { controls: { id: string; bounds?: unknown }[] };
    expect(controls.find((entry) => entry.id === "latency")?.bounds).toEqual({ min: 0, max: 900, step: 50, unit: "ms" });
    expect(controls.find((entry) => entry.id === "due")?.bounds).toEqual({ min: "2026-01-01" });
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
    await ask("run", { controlId: "boom", agent: "test-agent" });
    expect(list()[0]!.querySelector(".dev-status")!.textContent).toBe("Failed: test failure");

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

    // A variant switch rewrites only the iterbar query parameter: no navigation, so requests still run.
    history.replaceState(null, "", "/?iterbar=pricing%3Dv2");
    socket.receive({
      schemaVersion: SCHEMA_VERSION, type: "controls.request", requestId: "cq_test_v", pageId: hello.pageId, pageUrl: hello.pageUrl,
      op: "run", controlId: "seed", agent: "test-agent",
    });
    await settle();
    await settle();
    expect(socket.sent.at(-1)).toMatchObject({ requestId: "cq_test_v", result: { ok: true } });
    history.replaceState(null, "", "/");
    calls.length = 1;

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
