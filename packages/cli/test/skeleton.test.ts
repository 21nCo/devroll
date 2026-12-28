import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const review = fileURLToPath(new URL("../../review/", import.meta.url));
const forbidden = /(?:packages\/(?:probe|review|tools)\/dist\/|@modelcontextprotocol|@mcpfn|playwright|\/ajv\/)/i;
// Node 22 reports its built-in SQLite, which Probe uses, as experimental on stderr.
const quietSqlite = "--disable-warning=ExperimentalWarning";
let cwd: string;

beforeEach(async () => { cwd = await mkdtemp(path.join(tmpdir(), "devroll-skeleton-")); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

function cli(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [quietSqlite, bin, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 8_000,
    env: { ...process.env, NODE_DEBUG: "", ...env },
  });
}

async function stoppedFixture() {
  await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
    version: 1, project: { id: "test-skeleton" }, profiles: { default: { proxy: false } },
  }));
  const stateDir = path.join(cwd, "state");
  const trust = cli(["ps", "--trust", "--state-dir", stateDir, "--json"]);
  expect(trust.status, trust.stderr + trust.stdout).toBe(0);
  return ["--state-dir", stateDir, "--json"];
}

describe("compiled Devroll CLI", () => {
  it("prints the two catalog records without loading area executors", () => {
    const result = cli(["list", "--json"], { NODE_DEBUG: "esm" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      tools: [
        { id: "diffpanel", name: "Diffpanel", summary: expect.any(String), packageName: "diffpanel", status: "preview" },
        { id: "iterbar", name: "Iterbar", summary: expect.any(String), packageName: "iterbar", status: "preview" },
      ],
    });
    expect(result.stderr).toContain("/dist/catalog.js");
    expect(result.stderr).not.toMatch(/\/groups\/|packages\/dev\/dist\/|@clifn/);
    expect(result.stderr).not.toMatch(forbidden);
  });

  it("delegates ps and up without loading unrelated groups", async () => {
    const flags = await stoppedFixture();
    const status = cli(["ps", ...flags], { NODE_DEBUG: "esm" });
    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      ok: true, state: "stopped", runtime: "default", processes: [], services: [], urls: {},
    });
    expect(status.stderr).toContain("/dev/dist/cli/index.js");
    expect(status.stderr).not.toMatch(forbidden);
    const start = cli(["up", "--config", "missing.json", ...flags], { NODE_DEBUG: "esm" });
    expect(start.status, start.stderr).toBe(1);
    expect(JSON.parse(start.stdout)).toMatchObject({ ok: false, error: { code: "DEVFN_CONFIG_NOT_FOUND" } });
    expect(start.stderr).toContain("/dev/dist/cli/index.js");
    expect(start.stderr).not.toMatch(forbidden);
  });

  it("writes the existing Review templates and refuses to overwrite them", async () => {
    const args = ["review", "init", "--root", cwd];
    const created = cli(args);
    expect(created.status, created.stderr).toBe(0);
    const files = [".devroll/review/config.json", ".devroll/review/policy.json"];
    expect(created.stdout.trim().split(/\r?\n/).map(file => file.replaceAll("\\", "/"))).toEqual(files);
    const before = await Promise.all(files.map(file => readFile(path.join(cwd, file), "utf8")));
    expect(cli(args).status).toBe(1);
    expect(await Promise.all(files.map(file => readFile(path.join(cwd, file), "utf8")))).toEqual(before);
    expect(cli(["review", "--gate", "--help"]).status).toBe(1);
  });

  it("passes through Probe help and lists an empty session store", () => {
    const probe = cli(["probe", "help"]);
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout).toContain("browsers install");
    const list = cli(["probe", "session", "list", "--json"]);
    expect(list.status, list.stderr).toBe(0);
    expect(list.stderr).toBe("");
    expect(JSON.parse(list.stdout)).toEqual({ ok: true, schemaVersion: "1.0", data: { sessions: [] }, warnings: [] });
  });

  it("serves the catalog over MCP, excludes parent manifests, and exits at EOF", async () => {
    const workspace = path.join(cwd, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(cwd, "devroll.config.json"), JSON.stringify({
      version: 1, project: { id: "test-parent" }, profiles: { default: { proxy: false } },
    }));
    const child = spawn(process.execPath, [bin, "mcp", "--stdio"], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, XDG_STATE_HOME: path.join(cwd, "state") },
    });
    const exited = once(child, "close");
    void exited.catch(() => {});
    const timer = setTimeout(() => child.kill("SIGTERM"), 8_000);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    async function request(id: number, method: string, params?: object) {
      send({ id, method, params });
      const line = await lines.next();
      expect(line.done, stderr).not.toBe(true);
      const response = JSON.parse(line.value as string);
      expect(response.id).toBe(id);
      expect(response).not.toHaveProperty("error");
      return response.result;
    }
    try {
      const init = await request(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      });
      expect(init.serverInfo.name).toBe("devroll");
      expect(init.capabilities).toHaveProperty("tools");
      send({ method: "notifications/initialized" });
      const listed = await request(2, "tools/list");
      expect(listed.tools.map((tool: { name: string }) => tool.name)).toContain("devroll_list");
      const result = await request(3, "tools/call", { name: "devroll_list", arguments: {} });
      expect(result.structuredContent).toMatchObject({
        ok: true, tools: [{ id: "diffpanel" }, { id: "iterbar" }],
      });
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      const status = await request(4, "tools/call", { name: "devroll_ps", arguments: {} });
      expect(status).toMatchObject({
        isError: true, structuredContent: { ok: false, error: { code: "DEVFN_CONFIG_NOT_FOUND" } },
      });
      child.stdin.end();
      expect(await exited, stderr).toEqual([0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited.catch(() => {});
      clearTimeout(timer);
    }
  }, 10_000);

  it.skipIf(process.platform === "win32")("loads each Harness entry and closes a fake session", () => {
    execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      const [core, claude, codex, kit, protocol, owned, example, testing] = await Promise.all(
        ["", "/claude-code", "/codex", "/kit", "/protocol", "/owned", "/example", "/testing"]
          .map(entry => import("@devroll/harness" + entry))
      );
      assert.equal(typeof claude.claudeCode.start, "function");
      assert.equal(typeof codex.codex.start, "function");
      assert.equal(typeof kit.runProcessGroup, "function");
      assert.equal(typeof owned.startOwnedTurn, "function");
      const parser = protocol.createCliParser({ kind: "codex", emit: () => true });
      parser.push(Buffer.from('{"type":"turn.completed"}'));
      assert.equal(parser.finish({ code: 0, signal: null, error: null }).status, "completed");
      const cli = testing.createFakeAgentCli({ kind: "line-agent" });
      try {
        const session = core.createAgentSession({
          adapter: example.lineAgent, cwd: cli.directory, executable: cli.executable, permission: "read-only"
        });
        await session.close();
        await session.closed;
      } finally {
        await cli.cleanup();
      }
    `], { cwd: review, timeout: 8_000 });
  });
});
