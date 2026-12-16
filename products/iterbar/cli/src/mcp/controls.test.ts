import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { webSocketProtocols, type ControlRunEntry, type ControlsRequest } from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CONTROL_RUNS_FILE, CONTROL_TIMEOUT_MS, ControlRunLog, MAX_CONTROL_RUNS } from "../daemon/controls.js";
import { startDaemon, type RunningDaemon } from "../daemon/index.js";
import { bearer, json, send } from "../daemon/test-support/client.js";
import { temporaryProject } from "../store/test-support/helpers.js";
import { createIterbarMcpServer } from "./server.js";

const DEV_ORIGIN = "http://localhost:5173";
const PAGE_URL = `${DEV_ORIGIN}/inbox`;
const AGENT = { name: "test-agent", version: "1.0.0" };

let root: string;
/** Everything a test opened, closed in reverse order after it. */
let teardown: (() => unknown)[] = [];
const unexpected: unknown[] = [];

beforeEach(async () => {
  const project = await temporaryProject();
  root = project.root;
  teardown = [project.cleanup];
});

afterEach(async () => {
  for (const step of teardown.reverse()) await step();
  expect(unexpected.splice(0)).toEqual([]);
});

/** A test daemon with the dev server's origin registered, as `iterbar dev` does. */
async function start(): Promise<RunningDaemon> {
  const daemon = await startDaemon({ projectRoot: root, onError: (error) => unexpected.push(error) });
  teardown.push(() => daemon.close());
  const response = await send(daemon.info, {
    method: "POST",
    path: "/origins",
    headers: { ...bearer(daemon.info.token), ...json },
    body: JSON.stringify({ schemaVersion: 2, origins: [DEV_ORIGIN] }),
  });
  expect(response.status, response.text).toBe(200);
  return daemon;
}

/** An agent: the official SDK client, in process, connected to the Iterbar MCP server for the test project. */
async function connectAgent(): Promise<Client> {
  const mcp = createIterbarMcpServer({ projectRoot: root, onError: (error) => unexpected.push(error) });
  teardown.push(() => mcp.close());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.server.connect(serverTransport);
  const client = new Client(AGENT);
  await client.connect(clientTransport);
  teardown.push(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })) as CallToolResult;
}

async function ok<T = Record<string, unknown>>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await call(client, name, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as T;
}

async function errorCode(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await call(client, name, args);
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: { code: string } }).error.code;
}

type Behaviour = "answer" | "silent" | "disconnect" | "malformed" | "throw-long" | "huge-result" | "deep";

/** A synthetic dev page: it connects from the dev server's origin and answers control requests like the bar's registry. */
class FakePage {
  readonly requests: ControlsRequest[] = [];
  /** What the page does with a run request. */
  onRun: Behaviour = "answer";
  /** A URL the page navigates to (saying hello again) before it answers its next list request. */
  navigateOnList: string | null = null;
  readonly state: Record<string, unknown> = { theme: "light", offline: false, unread: 3, "seed.urgent": null };

  private constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => this.#answer(JSON.parse(String(data)) as ControlsRequest));
  }

  static async open(daemon: RunningDaemon, origin: string | null = DEV_ORIGIN, pageUrl = PAGE_URL): Promise<FakePage> {
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.info.port}/events`, webSocketProtocols(daemon.info.token), {
      ...(origin === null ? {} : { origin }),
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const page = new FakePage(socket);
    teardown.push(() => page.close());
    socket.send(JSON.stringify({ schemaVersion: 2, type: "controls.page", pageUrl, pageId: "page-1" }));
    // The hello is handled before any later request the test sends over HTTP.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return page;
  }

  get runs(): ControlsRequest[] {
    return this.requests.filter((request) => request.op === "run");
  }

  #reply(request: ControlsRequest, body: Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ schemaVersion: 2, type: "controls.response", requestId: request.requestId, ...body }));
  }

  #answer(request: ControlsRequest): void {
    this.requests.push(request);
    if (request.op === "list") {
      if (this.navigateOnList) {
        this.socket.send(JSON.stringify({ schemaVersion: 2, type: "controls.page", pageUrl: this.navigateOnList, pageId: "page-2" }));
        this.navigateOnList = null;
      }
      this.#reply(request, {
        result: {
          controls: [
            { id: "seed.urgent", label: "+ Urgent ask (mock)", group: "Data", kind: "action", state: null },
            { id: "theme", label: "Theme", group: "Look", kind: "select", options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }], state: this.state.theme },
            { id: "offline", label: "Offline", group: "Network", kind: "toggle", state: this.state.offline },
            { id: "unread", label: "Unread", group: "Data", kind: "value", state: this.state.unread },
          ],
          groups: ["Data", "Look", "Network"],
          presets: [{ id: "empty-inbox", label: "Empty inbox" }],
        },
      });
      return;
    }
    if (request.op === "state") {
      const ids = request.controlId === undefined ? Object.keys(this.state) : [request.controlId];
      this.#reply(request, { result: { states: ids.map((id) => ({ id, state: this.state[id] ?? null })) } });
      return;
    }
    if (this.onRun === "silent") return;
    if (this.onRun === "disconnect") {
      this.socket.close();
      return;
    }
    if (this.onRun === "malformed") {
      this.#reply(request, { result: { ok: "yes" } });
      return;
    }
    if (this.onRun === "throw-long") {
      this.#reply(request, { result: { ok: false, error: "x".repeat(5000) } });
      return;
    }
    if (this.onRun === "deep") {
      this.socket.send(`{"schemaVersion":2,"type":"controls.response","requestId":"${request.requestId}","result":{"ok":true,"result":${"[".repeat(5000)}${"]".repeat(5000)}}}`);
      return;
    }
    if (this.onRun === "huge-result") {
      this.#reply(request, { result: { ok: true, result: "y".repeat(20_000) } });
      return;
    }
    const id = request.controlId ?? "";
    if (id === "theme") this.state.theme = request.input;
    if (id === "offline") this.state.offline = request.input ?? !this.state.offline;
    const result = id === "seed.urgent" ? { created: 1 } : undefined;
    this.#reply(request, {
      result: { ok: true, ...(request.input === undefined ? {} : { input: request.input }), ...(result ? { result } : {}), state: this.state[id] ?? null },
    });
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
  }
}

describe("Iterbar MCP dev controls", { timeout: 60_000 }, () => {
  it("offers the controls tools next to the feedback tools", async () => {
    const client = await connectAgent();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["list_controls", "run_control", "get_control_state", "wait_for_feedback", "set_status"]));
  });

  it("lists the connected page's controls, groups and presets", async () => {
    const daemon = await start();
    await FakePage.open(daemon);
    const client = await connectAgent();
    const listed = await ok<{ pageUrl: string; controls: { id: string; kind: string; state: unknown }[]; groups: string[]; presets: unknown[] }>(
      client, "list_controls");
    expect(listed.pageUrl).toBe(PAGE_URL);
    expect(listed.controls.map((control) => [control.id, control.kind, control.state])).toEqual([
      ["seed.urgent", "action", null], ["theme", "select", "light"], ["offline", "toggle", false], ["unread", "value", 3],
    ]);
    expect(listed.groups).toEqual(["Data", "Look", "Network"]);
    expect(listed.presets).toEqual([{ id: "empty-inbox", label: "Empty inbox" }]);
  });

  it("runs declared controls through the page and reads their state", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    const client = await connectAgent();

    const action = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "seed.urgent", input: { count: 1 } });
    expect(action.run).toMatchObject({
      kind: "control_run", controlId: "seed.urgent", input: { count: 1 }, ok: true, result: { created: 1 }, agent: AGENT.name, pageUrl: PAGE_URL,
    });
    const select = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "theme", input: "dark" });
    expect(select.run).toMatchObject({ ok: true, state: "dark" });
    const toggle = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "offline" });
    expect(toggle.run).toMatchObject({ ok: true, state: true });
    expect(page.requests.every((request) => request.pageId === "page-1" && request.pageUrl === PAGE_URL)).toBe(true);
    expect(page.runs.map((run) => [run.controlId, run.input])).toEqual([["seed.urgent", { count: 1 }], ["theme", "dark"], ["offline", undefined]]);
    // The page learns which agent asked, so its Dev sheet can say so.
    expect(page.runs.every((run) => run.agent === AGENT.name)).toBe(true);

    expect(await ok(client, "get_control_state", { controlId: "theme" })).toEqual({ pageUrl: PAGE_URL, states: [{ id: "theme", state: "dark" }] });
    const all = await ok<{ states: { id: string; state: unknown }[] }>(client, "get_control_state");
    expect(all.states).toEqual(expect.arrayContaining([{ id: "offline", state: true }, { id: "unread", state: 3 }]));
  });

  it("stores every run with the agent's name and lists it with the feedback", async () => {
    const daemon = await start();
    await FakePage.open(daemon);
    const client = await connectAgent();
    const { run } = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "theme", input: "dark" });

    const listed = await ok<{ items: unknown[]; controlRuns: ControlRunEntry[] }>(client, "list_feedback");
    expect(listed.controlRuns).toEqual([run]);
    expect(run).toMatchObject({ agent: AGENT.name, controlId: "theme", input: "dark", createdAt: expect.any(String) });

    // The daemon's own listing carries it too, and it survives a daemon restart.
    await daemon.close();
    const restarted = await start();
    const response = await send(restarted.info, { path: "/feedback", headers: bearer(restarted.info.token) });
    expect((JSON.parse(response.text) as { controlRuns: ControlRunEntry[] }).controlRuns).toEqual([run]);
  });

  it("refuses an undeclared control, an undeclared option and input a control does not take, without running anything", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    const client = await connectAgent();
    expect(await errorCode(client, "run_control", { controlId: "seed.missing" })).toBe("unknown_control");
    expect(await errorCode(client, "get_control_state", { controlId: "seed.missing" })).toBe("unknown_control");
    expect(await errorCode(client, "run_control", { controlId: "theme", input: "sepia" })).toBe("invalid_input");
    expect(await errorCode(client, "run_control", { controlId: "theme" })).toBe("invalid_input");
    expect(await errorCode(client, "run_control", { controlId: "offline", input: "yes" })).toBe("invalid_input");
    expect(await errorCode(client, "run_control", { controlId: "unread", input: 4 })).toBe("invalid_input");
    expect(page.runs).toEqual([]);
  });

  it("answers no_page without a connected dev page, and never takes a socket without the dev server's origin for one", async () => {
    const daemon = await start();
    const client = await connectAgent();
    expect(await errorCode(client, "list_controls")).toBe("no_page");
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("no_page");
    // A local tool's socket carries the token but no Origin: its hello is ignored.
    const tool = await FakePage.open(daemon, null);
    // A page that names a URL on another origin than its own is ignored too.
    const elsewhere = await FakePage.open(daemon, DEV_ORIGIN, "http://localhost:9999/");
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("no_page");
    expect(await errorCode(client, "list_controls", { pageUrl: PAGE_URL })).toBe("no_page");
    expect([...tool.requests, ...elsewhere.requests]).toEqual([]);
  });

  it("refuses a request without the daemon token", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    const body = JSON.stringify({ schemaVersion: 2, controlId: "seed.urgent", agent: "intruder" });
    const missing = await send(daemon.info, { method: "POST", path: "/controls/runs", headers: json, body });
    expect(missing.status).toBe(401);
    const wrong = await send(daemon.info, { method: "POST", path: "/controls/runs", headers: { ...bearer("0".repeat(64)), ...json }, body });
    expect(wrong.status).toBe(401);
    const list = await send(daemon.info, { path: "/controls" });
    expect(list.status).toBe(401);
    expect(page.requests).toEqual([]);
  });

  it("answers no_page when the page disconnects mid-run, and records the unconfirmed run", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    page.onRun = "disconnect";
    const client = await connectAgent();
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("no_page");
    const listed = await ok<{ controlRuns: ControlRunEntry[] }>(client, "list_feedback");
    expect(listed.controlRuns).toMatchObject([{ controlId: "seed.urgent", ok: false, agent: AGENT.name, error: expect.stringContaining("no_page") }]);
  });

  it("times a run out after 10 seconds with control_timeout", async () => {
    expect(CONTROL_TIMEOUT_MS).toBe(10_000);
    const daemon = await start();
    const page = await FakePage.open(daemon);
    page.onRun = "silent";
    const client = await connectAgent();
    const started = Date.now();
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("control_timeout");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(CONTROL_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(CONTROL_TIMEOUT_MS + 5_000);
    const listed = await ok<{ controlRuns: ControlRunEntry[] }>(client, "list_feedback");
    expect(listed.controlRuns).toMatchObject([{ controlId: "seed.urgent", ok: false, error: expect.stringContaining("control_timeout") }]);
  });

  it("never runs a request on a page that navigated after it was picked", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    page.navigateOnList = `${DEV_ORIGIN}/settings`;
    const client = await connectAgent();
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent", pageUrl: PAGE_URL })).toBe("no_page");
    expect(page.runs).toEqual([]);
    expect((await ok<{ pageUrl: string }>(client, "list_controls")).pageUrl).toBe(`${DEV_ORIGIN}/settings`);
  });

  it("records a run whose answer is malformed as unconfirmed, and caps stored errors and values", async () => {
    const daemon = await start();
    const page = await FakePage.open(daemon);
    const client = await connectAgent();
    page.onRun = "malformed";
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("internal");
    page.onRun = "throw-long";
    const failed = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "seed.urgent" });
    expect(failed.run).toMatchObject({ ok: false });
    expect(failed.run.error).toHaveLength(2000);
    page.onRun = "deep";
    expect(await errorCode(client, "run_control", { controlId: "seed.urgent" })).toBe("internal");
    page.onRun = "huge-result";
    const huge = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "seed.urgent" });
    expect(huge.run.result).toEqual({ "iterbar.truncated": true, bytes: 20_002 });
    const listed = await ok<{ controlRuns: ControlRunEntry[] }>(client, "list_feedback");
    expect(listed.controlRuns.map((run) => run.ok)).toEqual([false, false, false, true]);
    expect(listed.controlRuns[0]?.error).toContain("malformed");
  });

  it("keeps the next run after a line a crash cut short", async () => {
    const { directory } = iterbarPaths(root);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, CONTROL_RUNS_FILE), '{"schemaVersion":2,"id":"cr_cut');
    const daemon = await start();
    await FakePage.open(daemon);
    const client = await connectAgent();
    const { run } = await ok<{ run: ControlRunEntry }>(client, "run_control", { controlId: "theme", input: "dark" });
    await daemon.close();
    const restarted = await start();
    const response = await send(restarted.info, { path: "/feedback", headers: bearer(restarted.info.token) });
    expect((JSON.parse(response.text) as { controlRuns: ControlRunEntry[] }).controlRuns).toEqual([run]);
  });

  it("compacts the run log without losing or repeating runs appended while it rewrites", async () => {
    const { directory, tmpDirectory } = iterbarPaths(root);
    await mkdir(tmpDirectory, { recursive: true });
    const log = new ControlRunLog(directory, tmpDirectory, { onError: (error) => unexpected.push(error) });
    const run = { pageUrl: PAGE_URL, controlId: "seed.urgent", ok: true, agent: AGENT.name };
    const total = 2 * MAX_CONTROL_RUNS + 50;
    const appended = await Promise.all(Array.from({ length: total }, () => log.append(run)));
    await log.close();
    const reloaded = await new ControlRunLog(directory, tmpDirectory).list();
    expect(reloaded.map((entry) => entry.id)).toEqual(appended.slice(-MAX_CONTROL_RUNS).map((entry) => entry.id));
    const lines = (await readFile(join(directory, CONTROL_RUNS_FILE), "utf8")).trim().split("\n");
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.length).toBeLessThanOrEqual(2 * MAX_CONTROL_RUNS);
  });

  it("writes no run once another process owns the store, and still answers with the run", async () => {
    const { directory, tmpDirectory } = iterbarPaths(root);
    await mkdir(tmpDirectory, { recursive: true });
    const reported: unknown[] = [];
    const lost = new Error("lock_lost");
    const log = new ControlRunLog(directory, tmpDirectory, { onError: (error) => reported.push(error), assertHeld: () => Promise.reject(lost) });
    const entry = await log.append({ pageUrl: PAGE_URL, controlId: "seed.urgent", ok: true, agent: AGENT.name });
    expect(entry).toMatchObject({ controlId: "seed.urgent", ok: true });
    expect(reported).toEqual([lost]);
    await expect(readFile(join(directory, CONTROL_RUNS_FILE), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
