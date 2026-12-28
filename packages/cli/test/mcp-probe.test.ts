import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { configDigest, defaultStateDir, trustProject } from "@devroll/dev/config";
import { expect, it } from "vitest";
import { loadIsolatedProbeConfig } from "../src/tools/probe-config-loader.js";

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

it("initializes unified MCP and lists Probe tools without loading Playwright", async () => {
  const child = spawn(process.execPath, [bin, "mcp", "--stdio"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NODE_DEBUG: "esm,module", NODE_OPTIONS: undefined },
  });
  const exited = once(child, "close");
  void exited.catch(() => {});
  const watchdog = setTimeout(() => child.kill("SIGTERM"), 8_000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const receive = async () => {
    const line = await lines.next();
    expect(line.done, stderr).toBe(false);
    return JSON.parse(line.value!);
  };
  try {
    send({ id: 1, method: "initialize", params: {
      protocolVersion: "2024-11-05", clientInfo: { name: "test-client", version: "1.0.0" }, capabilities: {},
    } });
    expect(await receive()).toMatchObject({ id: 1, result: { serverInfo: { name: "devroll" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    expect(await receive()).toMatchObject({ id: 2, result: {
      tools: expect.arrayContaining([expect.objectContaining({ name: "devroll_probe_run_flow" })]),
    } });
    child.stdin.end();
    expect(await exited, stderr).toEqual([0, null]);
    expect(stderr.replaceAll("\\", "/")).not.toMatch(/\/(?:playwright|playwright-core)(?:[@/]|$)/im);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited.catch(() => {});
    clearTimeout(watchdog);
  }
}, 10_000);

it("keeps configuration output off stdio, checks links before evaluation, and finalizes the session on EOF", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-mcp-probe-")));
  const cwd = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  await mkdir(cwd);
  await mkdir(outside);
  const loads = path.join(cwd, "config-loads.txt");
  const noisyConfig = `
    const { appendFileSync, writeSync } = require("node:fs");
    appendFileSync(${JSON.stringify(loads)}, "loaded\\n");
    console.log("test console output");
    process.stdout.write("test stream output\\n");
    writeSync(1, "test descriptor output\\n");
  `;
  await writeFile(path.join(outside, "config.cjs"), noisyConfig + "module.exports = {};");
  await symlink(outside, path.join(cwd, "linked-artifacts"), "junction");
  await symlink(path.join(outside, "missing"), path.join(cwd, "dangling"), "junction");
  await writeFile(path.join(outside, "flow.yaml"), "version: 1\nsteps: []\n");
  const externalUrl = pathToFileURL(path.join(cwd, "linked-artifacts", "flow.yaml")).href;
  await writeFile(path.join(cwd, "flow.yaml"), `version: 1\nsteps:\n  - command: page.open\n    url: ${externalUrl}\n`);
  await writeFile(path.join(cwd, "invalid-root.cjs"), noisyConfig + 'module.exports = { artifactRoot: "linked-artifacts" };');
  await writeFile(path.join(cwd, "local.cjs"), noisyConfig + 'module.exports = { artifactRoot: "probe-output" };');
  await mkdir(path.join(cwd, ".artifacts"));
  await writeFile(path.join(outside, "linked-session.json"), "{}");
  await symlink(outside, path.join(cwd, ".artifacts", "session-state"), "junction");

  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state") };
  const child = spawn(process.execPath, [bin, "mcp", "--stdio"], {
    cwd, stdio: ["pipe", "pipe", "pipe"], env,
  });
  const exited = once(child, "close");
  void exited.catch(() => {});
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  const watchdog = setTimeout(() => { child.kill("SIGTERM"); }, 17_000);
  let id = 0;
  function send(message: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  async function request(method: string, params?: object) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    const reply = await reader.next();
    expect(reply.done, stderr).toBe(false);
    const message = JSON.parse(reply.value!);
    expect(message).toMatchObject({ jsonrpc: "2.0", id: requestId });
    expect(message.error).toBeUndefined();
    return message.result;
  }
  function call(name: string, args: object) {
    return request("tools/call", { name: `devroll_probe_${name}`, arguments: args });
  }
  try {
    await request("initialize", {
      protocolVersion: "2024-11-05", clientInfo: { name: "test-client", version: "1.0.0" }, capabilities: {},
    });
    send({ method: "notifications/initialized" });
    for (const configPath of ["linked-artifacts/config.cjs", "../outside/config.cjs", path.join(outside, "config.cjs")]) {
      expect(await call("session_start", { configPath })).toMatchObject({
        isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: expect.stringContaining("workspace") } },
      });
    }
    const untrusted = {
      isError: true, structuredContent: { error: {
        code: "E_CONFIG_UNTRUSTED",
        message: `Agent tools cannot use local.cjs until you trust it: project configuration can run code on this computer. Review the file, then run in ${cwd}: devroll mcp trust local.cjs`,
      } },
    };
    expect(await call("session_start", { configPath: "local.cjs" })).toMatchObject(untrusted);
    await expect(readFile(loads)).rejects.toMatchObject({ code: "ENOENT" });
    const recorded = await promisify(execFile)(process.execPath, [bin, "mcp", "trust", "invalid-root.cjs", "local.cjs"], {
      cwd, env, timeout: 5_000,
    });
    expect(recorded.stdout).toBe(`Trusted invalid-root.cjs for agent tools in ${cwd}.\nTrusted local.cjs for agent tools in ${cwd}.\nTrust ends when a file changes.\n`);

    expect(await call("session_start", { configPath: "local.cjs", extraField: true })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_MCP_INVALID_ARGS" } },
    });
    expect(await call("run_flow", { sessionId: "test-session", file: "linked-artifacts/flow.yaml" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID" } },
    });
    expect(await call("run_flow", { sessionId: "test-session", file: "flow.yaml" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: expect.stringContaining("workspace") } },
    });
    expect(await call("page_open", { sessionId: "test-session", url: "view-source:file:///test" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: "Agent tools open http, https, file, data and about addresses, not view-source:" } },
    });
    expect(await call("report_export", { sessionId: "linked-session" })).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: expect.stringContaining("workspace") } },
    });
    for (const artifactRoot of ["linked-artifacts", "dangling/runs"]) {
      expect(await call("session_list", { artifactRoot })).toMatchObject({
        isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID" } },
      });
    }
    await expect(readFile(loads)).rejects.toMatchObject({ code: "ENOENT" });

    const denied = await call("session_start", { configPath: "invalid-root.cjs" });
    expect(denied).toMatchObject({
      isError: true, structuredContent: { error: { code: "E_CONFIG_INVALID", message: expect.stringContaining("artifactRoot") } },
    });
    const started = await call("session_start", {
      configPath: "local.cjs", sessionId: "test-session", runId: "test-run", url: "data:text/html,test-page",
    });
    expect(started, stderr).toMatchObject({
      isError: false, structuredContent: { ok: true, data: { sessionId: "test-session", runId: "test-run", artifactRoot: "probe-output/runs/test-run" } },
    });
    expect(await readFile(loads, "utf8")).toBe("loaded\nloaded\n");
    await writeFile(path.join(cwd, "local.cjs"), noisyConfig + 'module.exports = { artifactRoot: "edited" };');
    expect(await call("session_start", { configPath: "local.cjs" })).toMatchObject(untrusted);
    expect(await readFile(loads, "utf8")).toBe("loaded\nloaded\n");
    expect(await call("session_list", { artifactRoot: "probe-output" })).toMatchObject({
      isError: false, structuredContent: { ok: true, data: { sessions: [{ sessionId: "test-session", status: "running" }] } },
    });

    const statePath = path.join(cwd, "probe-output", "session-state", "test-session.json");
    await mkdir(path.join(cwd, "copied-output", "session-state"), { recursive: true });
    const copiedRun = path.join(cwd, "copied-output", "runs", "test-run");
    await mkdir(copiedRun, { recursive: true });
    for (const [from, to] of [
      [statePath, path.join(cwd, "copied-output", "session-state", "test-session.json")],
      [path.join(cwd, "probe-output", "runs", "test-run", "session.json"), path.join(copiedRun, "session.json")],
    ] as const) await writeFile(to, (await readFile(from, "utf8")).replaceAll("probe-output/", "copied-output/"));
    expect(await call("session_list", { artifactRoot: "copied-output" })).toMatchObject({
      isError: false, structuredContent: {
        data: { sessions: [{ sessionId: "test-session" }] },
        warnings: ["Session test-session is running from probe-output: tools act on that one, not on the session in copied-output."],
      },
    });

    child.stdin.end();
    expect(await exited, stderr).toEqual([0, null]);
    expect(await reader.next()).toMatchObject({ done: true });
    const session = JSON.parse(await readFile(path.join(cwd, "probe-output", "session-state", "test-session.json"), "utf8"));
    expect(session).toMatchObject({ status: "completed", endedAt: expect.any(String) });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited.catch(() => {});
    clearTimeout(watchdog);
    lines.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("refuses when config changes between its approved digest and the loader import", async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-probe-loader-")));
  try {
    const env = { ...process.env, XDG_STATE_HOME: path.join(cwd, "state") };
    const config = path.join(cwd, "probe.config.cjs");
    const effect = path.join(cwd, "evaluated");
    await writeFile(config, "module.exports = {};");
    const digest = await configDigest(config);
    await trustProject(cwd, config, defaultStateDir(env), digest);
    await writeFile(config, `require("node:fs").writeFileSync(${JSON.stringify(effect)}, "loaded"); module.exports = {};`);
    await expect(loadIsolatedProbeConfig(cwd, config, digest, env, AbortSignal.timeout(5_000)))
      .rejects.toMatchObject({ code: "E_CONFIG_UNTRUSTED" });
    await expect(readFile(effect)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
