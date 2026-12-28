import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const forbidden = /\/groups\/(?:probe|review)\.js|\/cli\/dist\/mcp\.js|\/packages\/(?:probe|review|tools)\/dist\/|\/(?:@mcpfn|@modelcontextprotocol)\/|\/(?:playwright(?:-core)?|ajv)(?:[@/])/i;
// Node 22 reports its built-in SQLite, which Probe uses, as experimental on stderr.
const quietSqlite = "--disable-warning=ExperimentalWarning";
let cwd: string;

beforeEach(async () => { cwd = await mkdtemp(path.join(tmpdir(), "devroll-loading-")); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

function cli(args: string[], options: { trace?: boolean; nodeArgs?: string[] } = {}) {
  return spawnSync(process.execPath, [quietSqlite, ...(options.nodeArgs ?? []), bin, ...args], {
    cwd,
    env: { ...process.env, NODE_DEBUG: options.trace ? "esm,module" : "", NODE_OPTIONS: undefined,
      DEVROLL_LAUNCHER_VERSION: undefined, DEVROLL_LAUNCHER_CWD: undefined },
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 8_000,
  });
}

describe("compiled Devroll loading", () => {
  it("lists the frozen catalog without evaluating Dev or loading other groups", () => {
    const result = cli(["list", "--json"], { trace: true });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      tools: [
        { id: "diffpanel", name: "Diffpanel", summary: expect.any(String), packageName: "diffpanel", status: "preview" },
        { id: "iterbar", name: "Iterbar", summary: expect.any(String), packageName: "iterbar", status: "preview" },
      ],
    });
    const trace = result.stderr.replaceAll("\\", "/");
    expect(trace).toContain("/dist/catalog.js");
    expect(trace).not.toMatch(/\/groups\/|\/packages\/dev\/dist\/|@clifn/);
    expect(trace).not.toMatch(forbidden);
  });

  it("leaves Probe, Review, Playwright, AJV and MCP unloaded on up and ps", async () => {
    await writeFile(path.join(cwd, "devroll.config.json"), JSON.stringify({
      version: 1, project: { id: "test-loading" }, profiles: { default: { proxy: false } },
    }));
    const flags = ["--state-dir", path.join(cwd, "state"), "--json"];
    const trust = cli(["ps", "--trust", ...flags]);
    expect(trust.status, trust.stderr + trust.stdout).toBe(0);
    const status = cli(["ps", ...flags], { trace: true });
    const up = cli(["up", "--config", "missing.json", ...flags], { trace: true });

    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, state: "stopped", runtime: "default" });
    expect(up.status, up.stderr + up.stdout).toBe(1);
    expect(JSON.parse(up.stdout)).toMatchObject({ ok: false, error: { code: "DEVFN_CONFIG_NOT_FOUND" } });
    for (const result of [status, up]) {
      const trace = result.stderr.replaceAll("\\", "/");
      expect(trace).toContain("/dev/dist/cli/index.js");
      expect(trace).not.toMatch(forbidden);
    }
  });

  it("prints the canonical setup order and the explicit localhost example", () => {
    const result = cli(["up", "--help"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: devroll dev <command> [options]");
    expect(result.stdout).toMatch(/First-time setup:[\s\S]*devroll dev init\.[\s\S]*devroll dev init --yes, review the file, then run devroll up --trust\.[\s\S]*devroll dev setup[\s\S]*devroll probe browsers install[\s\S]*devroll review init[\s\S]*Docker and the pinned test image/);
    expect(result.stdout).toContain("A worktree's default address contains a hash.");
    expect(result.stdout).toContain("devroll up --name shop serves https://shop.localhost.");
  });

  it("runs Review init in the invocation directory with separate JSON diagnostics", async () => {
    const result = cli(["review", "init", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const files = [path.join(".devroll", "review", "config.json"), path.join(".devroll", "review", "policy.json")];
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, files });
    for (const file of files) expect(JSON.parse(await readFile(path.join(cwd, file), "utf8"))).toBeTypeOf("object");

    const rejected = cli(["review", "--gate", "--help"]);
    expect(rejected.status, rejected.stderr).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(JSON.parse(rejected.stderr).message).toContain("--gate cannot be used with --help");
  });

  it("runs Probe persisted reads with the chosen artifact root and preserves error exits", async () => {
    const state = path.join(cwd, "test-artifacts", "session-state");
    await mkdir(state, { recursive: true });
    await writeFile(path.join(state, "sess_invalid.json"), "{}");
    const listed = cli(["probe", "session", "list", "--artifact-root", "test-artifacts", "--json"]);
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stderr).toBe("");
    expect(JSON.parse(listed.stdout)).toEqual({
      ok: true, schemaVersion: "1.0", data: { sessions: [] },
      warnings: ['Skipping malformed session state "sess_invalid.json".'],
    });
    const events = cli(["probe", "events", "console", "--session", "sess_missing", "--artifact-root", "test-artifacts", "--json"]);
    expect(events.status, events.stderr).toBe(3);
    expect(events.stdout).toBe("");
    expect(JSON.parse(events.stderr)).toMatchObject({
      ok: false, schemaVersion: "1.0", error: { code: "E_SESSION_NOT_FOUND" },
    });
  });

  it("flushes both Probe streams and exits even when the command leaves a handle open", () => {
    const size = 512 * 1024;
    const executor = `
      export async function executeCli(_argv, { io }) {
        setInterval(() => {}, 1000);
        io.stdout.write("o".repeat(${size}));
        io.stderr.write("e".repeat(${size}));
        return 3;
      }
    `;
    const loader = `
      export function resolve(specifier, context, next) {
        if (specifier === "@devroll/probe/cli") return {
          shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(executor)}),
        };
        return next(specifier, context);
      }
    `;
    const preload = `import { register } from "node:module";
      register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loader)}));
    `;
    const result = cli(["probe", "session", "start"], {
      nodeArgs: ["--import", "data:text/javascript," + encodeURIComponent(preload)],
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(3);
    expect(result.stdout.length).toBe(size);
    expect(result.stderr.length).toBe(size);
    expect(result.stdout).toMatch(/^o+$/);
    expect(result.stderr).toMatch(/^e+$/);
  });
});
