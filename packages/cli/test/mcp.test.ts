import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { defaultStateDir, trustProject } from "@devroll/dev/config";
import { createRunManifest } from "@devroll/probe/contracts";
import type { ProbefnRuntime } from "@devroll/probe/mcp-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveMcp } from "../src/mcp.js";

type Invocation = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout(text: string): void;
  stderr(text: string): void;
  signal: AbortSignal;
};

const fake = vi.hoisted(() => ({
  stdin: undefined as unknown as PassThrough,
  stdout: undefined as unknown as PassThrough,
  dev: vi.fn<(argv: readonly string[], options: Invocation) => Promise<number>>(),
  boundedDev: vi.fn<(argv: readonly string[], options: Invocation) => Promise<number>>(),
  review: vi.fn<(argv: readonly string[], options: Invocation) => Promise<number>>(),
}));

vi.mock("node:process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:process")>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, key) {
        if (key === "stdin" || key === "stdout") return fake[key];
        return Reflect.get(target, key);
      },
    }),
  };
});

vi.mock("@devroll/tools", () => import("../../tools/src/index.js"));
vi.mock("@devroll/dev/cli", () => ({ runCli: fake.dev, runWorkspaceCli: fake.boundedDev }));
vi.mock("@devroll/review/cli", () => ({ runReviewCli: fake.review }));

const readOnly = [
  "devroll_list", "devroll_logs", "devroll_dev_runtimes", "devroll_probe_session_list",
  "devroll_probe_page_get_console", "devroll_probe_page_get_network", "devroll_probe_page_get_page_errors",
  "devroll_probe_page_get_layout_report",
];
const mutable = [
  "devroll_up", "devroll_down", "devroll_ps", "devroll_doctor", "devroll_dev_restart", "devroll_dev_url", "devroll_dev_ports",
  "devroll_review", "devroll_review_panel", "devroll_review_preflight", "devroll_review_report",
  "devroll_probe_session_start", "devroll_probe_session_stop", "devroll_probe_auth_profile_save",
  "devroll_probe_page_open", "devroll_probe_page_find", "devroll_probe_page_act", "devroll_probe_page_design_audit",
  "devroll_probe_checkpoint_create", "devroll_probe_baseline_record", "devroll_probe_baseline_compare",
  "devroll_probe_report_export", "devroll_probe_run_flow",
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  return { promise, resolve };
}

function untilAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function storedSession(runtime: ProbefnRuntime, artifactRoot: string, runId: string) {
  const { artifactStore, sessionManager } = runtime.createScope(artifactRoot);
  const paths = artifactStore.getRunPaths(runId);
  const manifest = createRunManifest({
    sessionId: "same", runId, mode: "debug", browser: "chromium", artifactRoot: paths.runRoot, status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    deterministic: {
      enabled: true, viewport: { width: 1440, height: 900 }, locale: "en-US", timezone: "UTC",
      colorScheme: "light", reducedMotion: "reduce", animationPolicy: "freeze", networkIdleMs: 10,
    },
  });
  await artifactStore.writeRunManifest(runId, manifest);
  await sessionManager.initialize({ ...manifest, manifestPath: paths.sessionManifestPath });
  await sessionManager.markRunning("same");
  return async () => (await sessionManager.read("same")).status;
}

describe("unified MCP over stdio", () => {
  let folder: string;
  let cwd: string;
  let controller: AbortController;
  let running: Promise<number> | undefined;
  let lines: ReturnType<typeof createInterface>;
  let replies: AsyncIterator<string>;
  let nextId: number;
  let errors: string[];

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-mcp-")));
    cwd = path.join(folder, "workspace");
    await mkdir(cwd);
    fake.stdin = new PassThrough();
    fake.stdout = new PassThrough();
    lines = createInterface({ input: fake.stdout });
    replies = lines[Symbol.asyncIterator]();
    controller = new AbortController();
    errors = [];
    nextId = 0;
    fake.dev.mockReset();
    fake.boundedDev.mockReset();
    fake.review.mockReset();
  });

  afterEach(async () => {
    controller.abort();
    await running;
    running = undefined;
    vi.restoreAllMocks();
    lines.close();
    fake.stdin.destroy();
    fake.stdout.destroy();
    await rm(folder, { recursive: true, force: true });
  });

  function send(message: object) {
    fake.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async function request(method: string, params?: object) {
    const id = ++nextId;
    send({ id, method, params });
    const reply = await replies.next();
    expect(reply.done, errors.join("")).toBe(false);
    const message = JSON.parse(reply.value);
    expect(message).toMatchObject({ jsonrpc: "2.0", id });
    expect(message.error).toBeUndefined();
    return message.result;
  }

  function call(name: string, args: object = {}) {
    return request("tools/call", { name, arguments: args });
  }

  async function start() {
    const stderr = new PassThrough();
    stderr.setEncoding("utf8").on("data", text => { errors.push(text); });
    running = serveMcp({
      cwd,
      env: { XDG_STATE_HOME: path.join(folder, "state"), GITHUB_EVENT_PULL_REQUEST_NUMBER: "17" },
      stdout: fake.stdout,
      stderr,
      signal: controller.signal,
    }, "0.1.0");
    const initialized = await request("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(initialized).toMatchObject({ serverInfo: { name: "devroll", version: "0.1.0" }, capabilities: { tools: {} } });
    send({ method: "notifications/initialized" });
  }

  it("exposes exactly the frozen names and access hints and exits at empty EOF", async () => {
    await start();
    const { tools } = await request("tools/list");
    expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...readOnly, ...mutable].sort());
    expect(tools.filter((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)
      .map((tool: { name: string }) => tool.name).sort()).toEqual([...readOnly].sort());
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
    expect(tools.find((tool: { name: string }) => tool.name === "devroll_probe_page_get_console").inputSchema.properties)
      .toMatchObject({ cursor: { minLength: 1, maxLength: 8192 }, limit: { minimum: 1, maximum: 1000 } });
    const listed = await call("devroll_list");
    expect(listed).toMatchObject({ isError: false, structuredContent: { ok: true, tools: [{ id: "diffpanel" }, { id: "iterbar" }] } });
    expect(JSON.parse(listed.content[0].text)).toEqual(listed.structuredContent);
    expect((await call("devroll_list", { config: "bogus.json" })).isError).toBe(true);
    fake.stdin.end();
    expect(await running).toBe(0);
    // The first server start in this file loads every tool's modules, which is slow on a busy machine.
  }, 30_000);

  it("routes Dev typed inputs and keeps untrusted and transitional JSON intact", async () => {
    const manifest = path.join(cwd, "project.json");
    await writeFile(manifest, "{}");
    fake.dev.mockImplementation(async (argv, options) => {
      options.stdout(argv[0] === "up"
        ? '{"ok":false,"error":{"code":"DEVFN_MANIFEST_UNTRUSTED","message":"Trust required."}}'
        : '{"ok":true,"state":"starting"}');
      return argv[0] === "up" ? 1 : 3;
    });
    await start();
    const started = await call("devroll_up", {
      config: "project.json", runtime: "test-run", profile: "test-profile", timeout: 1e-8,
      rerunTask: ["seed"], name: ["web=shop"],
    });
    expect(started).toMatchObject({ structuredContent: { ok: false, error: { code: "DEVFN_MANIFEST_UNTRUSTED" } }, isError: true });
    expect(fake.dev.mock.calls[0]?.[0]).toEqual([
      "up", "--runtime", "test-run", "--profile", "test-profile", "--timeout", "0.00000001",
      "--rerun-task", "seed", "--name", "web=shop", "--config", manifest, "--json",
    ]);
    expect(fake.dev.mock.calls[0]?.[1]).toMatchObject({ cwd, signal: expect.any(AbortSignal) });
    expect(await call("devroll_ps", { config: "project.json" })).toMatchObject({
      structuredContent: { ok: true, state: "starting" }, isError: true,
    });
    for (const [name, args] of [
      ["devroll_up", { trust: true }],
      ["devroll_up", { timeout: "1" }],
      ["devroll_up", { runtime: "invalid--" }],
      ["devroll_logs", { name: "--trust" }],
      ["devroll_logs", { tail: 1.5 }],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(fake.dev).toHaveBeenCalledTimes(2);
  });

  it("stops Dev discovery at the start folder before invoking a CLI", async () => {
    const parentManifest = path.join(folder, "devroll.config.ts");
    await writeFile(parentManifest, "export default {};");
    await symlink(folder, path.join(cwd, "parent"), "junction");
    fake.boundedDev.mockImplementation(async (_args, options) => {
      options.stdout('{"ok":true,"state":"attached","urls":{}}');
      return 0;
    });
    await start();
    for (const config of ["../devroll.config.ts", parentManifest, "parent/devroll.config.ts"]) {
      expect(await call("devroll_ps", { config })).toMatchObject({
        isError: true, structuredContent: { error: { code: "DEVFN_CONFIG_PATH_ESCAPE" } },
      });
    }
    expect(await call("devroll_ps")).toMatchObject({ isError: false, structuredContent: { state: "attached" } });
    expect(fake.dev).not.toHaveBeenCalled();
    expect(fake.boundedDev.mock.calls[0]?.[0]).toEqual(["status", "--json"]);
  });

  it("returns rejected gates, retains Review diagnostics, and rejects a client trust switch", async () => {
    const rejection = { report: "test-report.json", runId: "test-run", coverage: "complete", verdict: "changes_requested", gate: { passed: false, reason: "changes_requested" } };
    const diagnostics = { error: "REVIEWFN_PREFLIGHT_FAILED", message: "Missing test image." };
    fake.review.mockImplementation(async (argv, options) => {
      if (argv[0] === "preflight") {
        options.stderr("Review folder notice.\n");
        options.stderr(JSON.stringify(diagnostics, null, 2));
        return 1;
      }
      options.stdout(JSON.stringify(rejection));
      return 5;
    });
    await start();
    const result = await call("devroll_review_panel", { base: "main", head: "HEAD", pullRequest: 18, since: "HEAD~1", gate: true });
    expect(result).toMatchObject({ isError: true, structuredContent: rejection });
    expect(JSON.parse(result.content[0].text)).toEqual(rejection);
    expect(fake.review.mock.calls[0]?.[0]).toEqual([
      "panel", "--base", "main", "--head", "HEAD", "--pull-request", "18", "--since", "HEAD~1", "--gate", "--json",
    ]);
    expect(await call("devroll_review_preflight", { base: "main", head: "HEAD" }))
      .toMatchObject({ isError: true, structuredContent: diagnostics });
    expect(fake.review.mock.calls[1]?.[1].env.GITHUB_EVENT_PULL_REQUEST_NUMBER).toBe("17");
    for (const args of [
      { base: "main", head: "HEAD", trustedConfigFromBase: true },
      { base: "--help", head: "HEAD" },
      { base: "main", head: "HEAD", pullRequest: 1.5 },
      { base: "main", head: "HEAD", gate: "true" },
    ]) expect((await call("devroll_review", args)).isError).toBe(true);
    expect(fake.review).toHaveBeenCalledTimes(2);
  });

  it("rejects linked Review report files before the reader can create directories", async () => {
    await mkdir(path.join(folder, "output"));
    await mkdir(path.join(cwd, ".devroll", "review"), { recursive: true });
    await symlink(path.join(folder, "output"), path.join(cwd, ".devroll", "review", "output"), "junction");
    await start();
    expect(await call("devroll_review_report")).toMatchObject({
      isError: true, structuredContent: { error: "REVIEWFN_CONFIG_INVALID" },
    });
    expect(fake.review).not.toHaveBeenCalled();
  });

  it("returns Probe's existing error envelopes for validation and keeps persisted session listing", async () => {
    await start();
    const invalid = await call("devroll_probe_session_start", { configPath: "missing.ts", browser: "bad-browser" });
    expect(invalid).toMatchObject({ isError: true, structuredContent: { ok: false, schemaVersion: "1.0", error: { code: "E_MCP_INVALID_ARGS" } } });
    expect(JSON.parse(invalid.content[0].text)).toEqual(invalid.structuredContent);
    const blank = await call("devroll_probe_session_start", { configPath: " " });
    expect(blank).toMatchObject({ isError: true, structuredContent: { error: { code: "E_MCP_INVALID_ARGS" } } });
    expect(await call("devroll_probe_session_list", { artifactRoot: "empty" })).toMatchObject({
      isError: false, structuredContent: { ok: true, schemaVersion: "1.0", data: { sessions: [] }, warnings: [] },
    });
    expect(await call("devroll_probe_session_list", { artifactRoot: "../" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID" } },
    });
  });

  it("acts on the session in the artifact root it was last listed from", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const stored = new Runtime(cwd);
    const custom = await storedSession(stored, "custom", "custom-run");
    const standard = await storedSession(stored, ".artifacts", "default-run");
    await start();
    expect(await call("devroll_probe_session_list", { artifactRoot: "custom" })).toMatchObject({
      isError: false, structuredContent: { data: { sessions: [{ sessionId: "same", runId: "custom-run" }] }, warnings: [] },
    });
    expect(await call("devroll_probe_session_stop", { sessionId: "same" })).toMatchObject({ isError: false });
    expect([await custom(), await standard()]).toEqual(["completed", "running"]);

    // Once the listed session is gone, its ID never falls through to the one in the default root.
    await rm(path.join(cwd, "custom"), { recursive: true });
    expect(await call("devroll_probe_session_stop", { sessionId: "same" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_SESSION_NOT_FOUND" } },
    });
    expect(await standard()).toBe("running");

    await call("devroll_probe_session_list");
    expect(await call("devroll_probe_session_stop", { sessionId: "same" })).toMatchObject({ isError: false });
    expect(await standard()).toBe("completed");
  });

  it("stops a session in a custom artifact root when the default root is a link out of the workspace", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const custom = await storedSession(new Runtime(cwd), "custom", "custom-run");
    await mkdir(path.join(folder, "outside"));
    await symlink(path.join(folder, "outside"), path.join(cwd, ".artifacts"), "junction");
    await start();
    await call("devroll_probe_session_list", { artifactRoot: "custom" });
    expect(await call("devroll_probe_session_stop", { sessionId: "same" })).toMatchObject({ isError: false });
    expect(await custom()).toBe("completed");
    expect(await call("devroll_probe_session_stop", { sessionId: "unknown" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID" } },
    });
  });

  it("stops a session whose page ended on an address the tools do not open", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const stored = new Runtime(cwd);
    const status = await storedSession(stored, ".artifacts", "default-run");
    await stored.createScope(".artifacts").sessionManager.markRunning("same", { resolvedUrl: "chrome-error://chromewebdata/" });
    await start();
    expect(await call("devroll_probe_session_stop", { sessionId: "same" })).toMatchObject({ isError: false });
    expect(await status()).toBe("completed");
  });

  it.each(["auth-profiles", "auth-profiles/test-profile"])("keeps saved logins inside the workspace when %s is a link", async (name) => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const stored = new Runtime(cwd);
    await storedSession(stored, ".artifacts", "default-run");
    const { artifactStore, sessionManager } = stored.createScope(".artifacts");
    const storageStatePath = path.posix.join(artifactStore.getRunPaths("default-run").runRoot, "session-storage", "storage-state.json");
    await artifactStore.writeArtifact(storageStatePath, JSON.stringify({ cookies: [], origins: [] }));
    await sessionManager.markRunning("same", { artifacts: { storageStatePath } });
    const config = path.join(cwd, "config.cjs");
    await writeFile(config, "module.exports = {};");
    await trustProject(cwd, config, defaultStateDir({ XDG_STATE_HOME: path.join(folder, "state") }));
    const outside = path.join(folder, "outside");
    const linked = path.join(cwd, ".artifacts", name);
    await mkdir(outside);
    await mkdir(path.dirname(linked), { recursive: true });
    await symlink(outside, linked, "junction");
    await start();
    const refused = { isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: expect.stringMatching(/^Session artifact /) as string } } };
    expect(await call("devroll_probe_auth_profile_save", { sessionId: "same", profileId: "test-profile" })).toMatchObject(refused);
    expect(await readdir(outside)).toEqual([]);

    const login = name === "auth-profiles" ? path.join(outside, "test-profile") : outside;
    await mkdir(login, { recursive: true });
    await writeFile(path.join(login, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    expect(await call("devroll_probe_session_start", {
      configPath: "config.cjs", url: "http://localhost:1", authProfileId: "test-profile",
    })).toMatchObject(refused);
  });

  it("does not reuse another workspace's trust for the same canonical Probe config", async () => {
    const parent = cwd;
    cwd = path.join(parent, "nested");
    await mkdir(cwd);
    const config = path.join(cwd, "test config.cjs");
    const effect = path.join(cwd, "evaluated");
    await writeFile(config, `require("node:fs").writeFileSync(${JSON.stringify(effect)}, "loaded"); module.exports = {};`);
    await trustProject(parent, config, defaultStateDir({ XDG_STATE_HOME: path.join(folder, "state") }));
    await start();
    expect(await call("devroll_probe_session_start", { configPath: "test config.cjs" })).toMatchObject({
      isError: true, structuredContent: { error: {
        code: "E_CONFIG_UNTRUSTED", message: `Agent tools cannot use test config.cjs until you trust it: project configuration can run code on this computer. Review the file, then run in ${cwd}: devroll mcp trust 'test config.cjs'`,
      } },
    });
    await expect(readFile(effect)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("delivers request cancellation to Probe's registry-invalid callback", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const entered = deferred();
    const canceled = deferred();
    const actualInvalid = Runtime.prototype.handleInvalidToolArguments;
    const invalid = vi.spyOn(Runtime.prototype, "handleInvalidToolArguments")
      .mockImplementation(async function (this: ProbefnRuntime, name, args, signal) {
        entered.resolve();
        await untilAbort(signal!);
        canceled.resolve();
        return actualInvalid.call(this, name, args, signal);
      });
    await start();
    const requestId = ++nextId;
    send({
      id: requestId, method: "tools/call",
      params: { name: "devroll_probe_page_get_console", arguments: { sessionId: "test-session", limit: 0 } },
    });
    await entered.promise;
    send({ method: "notifications/cancelled", params: { requestId, reason: "test cancellation" } });
    await canceled.promise;
    expect(invalid.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect((await call("devroll_list")).isError).toBe(false);
  });

  it("aborts and drains active calls before closing the Probe owner, once", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const entered = deferred();
    const aborted = deferred();
    const exitOperation = deferred();
    const output: string[] = [];
    const actualCall = Runtime.prototype.callTool;
    const activeRuntime: { value?: ProbefnRuntime } = {};
    vi.spyOn(Runtime.prototype, "callTool").mockImplementation(async function (this: ProbefnRuntime, name, args, signal) {
      if (name !== "probefn_page_open") return actualCall.call(this, name, args, signal);
      activeRuntime.value = this;
      entered.resolve();
      await untilAbort(signal!);
      aborted.resolve();
      await exitOperation.promise;
      output.push("drained");
      return this.toToolResult({ ok: true, schemaVersion: "1.0", data: {}, warnings: [] });
    });
    const actualClose = Runtime.prototype.closeTransport;
    const close = vi.spyOn(Runtime.prototype, "closeTransport").mockImplementation(async function (this: ProbefnRuntime, owner) {
      expect(this).toBe(activeRuntime.value);
      output.push("close owner");
      await actualClose.call(this, owner);
      expect(owner.closed).toBe(true);
    });
    await start();
    try {
      send({ id: ++nextId, method: "tools/call", params: { name: "devroll_probe_page_open", arguments: { sessionId: "test-session", url: "/cart" } } });
      await entered.promise;
      fake.stdin.end();
      controller.abort();
      await aborted.promise;
      expect(close).not.toHaveBeenCalled();
    } finally {
      exitOperation.resolve();
    }
    expect(await running).toBe(0);
    expect(output).toEqual(["drained", "close owner"]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes independent owners on disconnect and reports failed cleanup", async () => {
    const { ProbefnRuntime: Runtime } = await import("@devroll/probe/mcp-server");
    const close = vi.spyOn(Runtime.prototype, "closeTransport").mockRejectedValueOnce(new Error("test cleanup failure"));
    await start();
    fake.stdin.destroy();
    expect(await running).toBe(1);
    expect(errors.join("")).toContain("test cleanup failure");

    fake.stdin = new PassThrough();
    await start();
    controller.abort();
    expect(await running).toBe(0);
    expect(close.mock.calls[0]?.[0]).not.toBe(close.mock.calls[1]?.[0]);
    expect(close.mock.instances[0]).not.toBe(close.mock.instances[1]);
  });
});
