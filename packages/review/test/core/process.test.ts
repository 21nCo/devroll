import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runProcess } from "../../src/cli/execution.js";
import { DEFAULT_CONFIG } from "../../src/core/index.js";
import { runProcessGroup } from "../../src/core/process.js";
import { ClaudeCodeHarnessAdapter } from "../../src/harness-claude-code/index.js";
import { CodexHarnessAdapter } from "../../src/harness-codex/index.js";

const { group, captured } = vi.hoisted(() => {
  const result = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false };
  const run = () => vi.fn<(...args: unknown[]) => Promise<typeof result>>(async () => result);
  return { group: run(), captured: run() };
});
vi.mock("@devroll/harness/kit", async importOriginal => ({
  ...await importOriginal<typeof import("@devroll/harness/kit")>(), runProcessGroup: group, runCapturedProcessGroup: captured,
}));

const actualPlatform = process.platform;
const onPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, "platform", { value, configurable: true });
let root: string;
let tools: string;
let checkout: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-launch-")));
  tools = path.join(root, "tools");
  checkout = path.join(root, "checkout");
  // The temporary folder is world-writable on Linux, which only the POSIX rules refuse.
  for (const directory of [tools, checkout]) {
    await mkdir(directory);
    for (const name of ["docker.exe", "git.exe", "codex.exe", "claude.exe"]) {
      await writeFile(path.join(directory, name), "test program");
      await chmod(path.join(directory, name), 0o755);
    }
  }
  await mkdir(path.join(checkout, ".git"));
});
afterEach(async () => {
  onPlatform(actualPlatform);
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

const options = (env: NodeJS.ProcessEnv) => ({ cwd: checkout, env, timeoutMs: 1_000, maxOutputBytes: 1_000 });

it("resolves a bare program name through PATH on Windows", async () => {
  onPlatform("win32");
  const searchPath = [checkout, tools].join(path.delimiter);
  await runProcessGroup("docker", ["info"], options({ Path: searchPath }));
  expect(group).toHaveBeenCalledExactlyOnceWith(path.join(tools, "docker.exe"), ["info"], expect.objectContaining({ cwd: checkout }));

  await expect(runProcessGroup("docker", ["info"], options({ PATH: checkout }))).rejects.toThrow("No trusted executable found for docker.");
  await expect(runProcessGroup("docker", ["info"], options({}))).rejects.toThrow("No trusted executable found for docker.");
  expect(group).toHaveBeenCalledTimes(1);
});

it("resolves the Git and Docker of the isolated test run the same way", async () => {
  onPlatform("win32");
  vi.stubEnv("PATH", [checkout, tools].join(path.delimiter));
  for (const name of ["git", "docker"]) {
    await runProcess(name, ["--version"], checkout, 1_000, 1_000);
    expect(captured).toHaveBeenLastCalledWith(path.join(tools, `${name}.exe`), ["--version"], expect.objectContaining({ cwd: checkout }), expect.anything());
  }
});

it.each([["codex", CodexHarnessAdapter], ["claude", ClaudeCodeHarnessAdapter]] as const)("finds %s when a copied Windows environment spells the variable Path", async (name, Adapter) => {
  onPlatform("win32");
  const adapter = new Adapter({ environment: { Path: [checkout, tools].join(path.delimiter) } });
  await adapter.preflight(DEFAULT_CONFIG);
  expect(group).toHaveBeenCalledExactlyOnceWith(path.join(tools, `${name}.exe`), ["--version"], expect.objectContaining({ env: expect.objectContaining({ PATH: expect.stringContaining(tools) }) }));
});

it("keeps absolute commands, and bare names on other systems, as they are", async () => {
  onPlatform("linux");
  await runProcessGroup("docker", [], options({ PATH: tools }));
  onPlatform("win32");
  await runProcessGroup(process.execPath, [], options({}));
  expect(group.mock.calls.map(([command]) => command)).toEqual(["docker", process.execPath]);
});

it.skipIf(process.platform === "win32")("starts host programs with a PATH that leaves out the checkout", async () => {
  onPlatform("linux");
  const searchPath = [checkout, ".", tools].join(path.delimiter);
  vi.stubEnv("PATH", searchPath);
  await runProcessGroup("docker", ["info"], options({ PATH: searchPath }));
  expect(group).toHaveBeenLastCalledWith("docker", ["info"], expect.objectContaining({ env: { PATH: tools } }));
  await runProcess("git", ["--version"], checkout, 1_000, 1_000);
  expect(captured).toHaveBeenLastCalledWith("git", ["--version"], expect.objectContaining({ env: expect.objectContaining({ PATH: tools }) }), expect.anything());

  await writeFile(path.join(checkout, "docker"), "test program", { mode: 0o755 });
  await symlink(path.join(checkout, "docker"), path.join(tools, "docker"));
  await expect(runProcessGroup("docker", ["info"], options({ PATH: tools }))).rejects.toThrow("docker resolves to");
  expect(group).toHaveBeenCalledOnce();
});
