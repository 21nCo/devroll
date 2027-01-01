import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { runCli } from "../../src/cli/index.js";
import { isProjectTrusted, trustProject } from "../../src/config/trust.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { findRemoteRuntime, writeReceipt } from "../../src/core/runtime.js";
import type { LifecycleReceipt } from "../../src/core/types.js";
import * as runner from "../../src/remote/runner.js";
import * as commands from "../../src/remote/command.js";
import { RemoteStartupError, remoteSyncFailureState } from "../../src/remote/startup-error.js";
import { processBirthSignature } from "../../src/processes/index.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-remote-status-"))); });
afterEach(() => rm(root, { recursive: true, force: true }));

async function status(birthSignature: string) {
  const { instanceId } = await resolveInstanceIdentity("preview-fixture", root);
  const now = new Date().toISOString();
  const runtimeDir = path.join(root, ".devfn", "instances", instanceId);
  const receipt: LifecycleReceipt = {
    version: 1, projectId: "preview-fixture", instanceId, profile: "default", root, runtimeDir, stateDir: path.join(root, "state"),
    startedAt: now, updatedAt: now, state: "ready", invocationId: "test-invocation", allocations: [], processes: [], services: [],
    routes: [{ id: `${instanceId}:web`, instanceId, hostname: "example.localhost", targetHost: "127.0.0.1", targetPort: 4100,
      tls: "internal", updatedAt: now, remotePreview: true, serviceProcess: { pid: process.pid, birthSignature } }],
    urls: { app: "https://example.localhost" }, environmentOutputs: [],
    remote: { machine: "example-host", registration: "test-registration", manifest: path.join(root, "devroll.config.json"),
      operationId: "test-operation", generation: 1, process: "web", controller: { pid: process.pid, birthSignature, startedAt: now } },
  };
  await writeReceipt(receipt);
  let output = "";
  await runCli(["status"], { cwd: root, stdout: (text: string) => { output += text; }, stderr: (text: string) => { output += text; } });
  return { output, stable: await findRemoteRuntime(root), copy: JSON.parse(await readFile(path.join(runtimeDir, "receipt.json"), "utf8")) as LifecycleReceipt };
}

it("names the route of a running remote preview", async () => {
  const { output, stable } = await status((await processBirthSignature(process.pid))!);
  expect(output).toContain("route web (example.localhost): healthy, connected to the other machine");
  expect(output).not.toContain("undefined");
  expect(stable?.state).toBe("ready");
});

it("records that the local helper ended without writing it", async () => {
  const { output, stable, copy } = await status("linux:1");
  const reason = "Preview paused. Run devroll up --on example-host to reconnect.";
  expect(output).toContain(`route web (example.localhost): unhealthy, ${reason}`);
  expect(output).not.toContain("undefined");
  for (const receipt of [stable, copy]) expect(receipt).toMatchObject({ state: "degraded", remote: { reason } });
});


it("stops remote discovery at an inner manifest or the workspace boundary", async () => {
  await status((await processBirthSignature(process.pid))!);
  const inner = path.join(root, "inner");
  await mkdir(inner);
  expect((await findRemoteRuntime(inner))?.root).toBe(root);
  expect(await findRemoteRuntime(inner, undefined, false)).toBeNull();
  await writeFile(path.join(inner, "devroll.config.json"), "{}");
  expect(await findRemoteRuntime(inner)).toBeNull();
});

it("uses a remote receipt only for the exact explicit manifest, even if that file is gone", async () => {
  await status((await processBirthSignature(process.pid))!);
  const alternate = path.join(root, "other.json");
  await writeFile(alternate, '{"version":1,"project":{"id":"other"},"profiles":{"default":{}}}');
  async function run(file: string, runtime = "default") {
    let output = "";
    await runCli(["status", "--config", file, "--runtime", runtime, "--json"], { cwd: root, stdout: (text) => { output += text; } });
    return output;
  }
  expect(await run("other.json")).not.toContain("example.localhost");
  expect(await run("devroll.config.json")).toContain("example.localhost");
  expect(await run("devroll.config.json", "other")).not.toContain("example.localhost");
});

it("gives the explicit config path when its directory is missing", async () => {
  let output = "";
  await runCli(["status", "--config", "missing/devroll.config.json", "--json"], { cwd: root, stdout: (text) => { output += text; } });
  expect(output).toContain(`Config file not found: ${path.join(root, "missing/devroll.config.json")}`);
});

it("names a missing explicit config folder on up", async () => {
  let output = "";
  await runCli(["up", "--on", "test-host", "--config", "missing/devroll.config.json", "--json"],
    { cwd: root, stdout: (text: string) => { output += text; } });
  expect(output).toContain(`The config folder is missing: ${path.join(root, "missing")}`);
});

it("matches a trusted manifest by its canonical checkout path", async () => {
  const checkout = path.join(root, "checkout");
  const alias = path.join(root, "alias");
  const file = path.join(checkout, "devroll.config.json");
  const stateDir = path.join(root, "state");
  await mkdir(checkout);
  await symlink(checkout, alias, "dir");
  await writeFile(file, "{}");
  await trustProject(alias, path.join(alias, "devroll.config.json"), stateDir);
  await expect(isProjectTrusted(checkout, file, stateDir)).resolves.toBe(true);
});

it("never uses a legacy trust record for the current target of an alias", async () => {
  const checkout = path.join(root, "checkout");
  const alias = path.join(root, "alias");
  const file = path.join(checkout, "devroll.config.json");
  const stateDir = path.join(root, "state");
  await mkdir(checkout);
  await symlink(checkout, alias, "dir");
  await writeFile(file, "{}");
  await trustProject(checkout, file, stateDir);
  const trustFile = path.join(stateDir, "trust.json");
  const trust = JSON.parse(await readFile(trustFile, "utf8"));
  Object.assign(trust.records[0], { root: alias, configPath: path.join(alias, "devroll.config.json") });
  await writeFile(trustFile, JSON.stringify(trust));
  await expect(isProjectTrusted(checkout, file, stateDir)).resolves.toBe(false);
});

it("finds an explicit manifest through a spelling that resolves to the recorded file", async () => {
  await status((await processBirthSignature(process.pid))!);
  const manifest = path.join(root, "devroll.config.json");
  const alias = "devroll.Config.json";
  await writeFile(manifest, "{}");
  const alternate = await realpath(path.join(root, alias)).then(() => alias, () => "config-alias.json");
  if (alternate !== alias) await symlink(manifest, path.join(root, alternate));
  await expect(findRemoteRuntime(root, undefined, false, alternate)).resolves.toMatchObject({ remote: { manifest } });
});

it.each([
  [["one\ntw", "o\nthree\n"], 1, "three\n"],
  [["one\n", "\nlast"], 2, "\nlast"],
  [["three\n"], 0, ""],
] as const)("tails complete lines across log chunks", (chunks, tail, expected) => {
  expect(commands.tailRemoteLogs(chunks, tail)).toBe(expected);
});

it("keeps a live allocation after an old deadline or missing service", async () => {
  const expiresAt = Date.now() + 60_000;
  await expect(commands.attachRecordedMachine(async () => ({ expiresAt }))).resolves.toEqual({ expiresAt });
  await expect(commands.attachRecordedMachine(async () => { throw Object.assign(new Error("Machine absent"), { code: "NOT_FOUND" }); })).resolves.toBeUndefined();
  await expect(commands.attachRecordedMachine(async () => { throw Object.assign(new Error("Transport unavailable"), { code: "MACHINE_LOST" }); })).rejects.toThrow("Transport unavailable");
});

it("fences fresh requests before a one-file apply as well as a multi-file apply", () => {
  for (const changedPaths of [["app.js"], ["app.js", "styles.css"]]) {
    expect(runner.remoteApplyState(changedPaths, "devroll.config.json", true, false)).toBe("committing");
  }
});

it.each([
  ["install", "The frozen dependency install failed."],
  ["service", "The remote app failed to start."],
] as const)("reports a failed first start when the %s phase fails", (phase, message) => {
  const failure = new RemoteStartupError(phase);
  expect(failure.message).toBe(message);
  expect(remoteSyncFailureState(failure, false)).toBe("failed");
  expect(remoteSyncFailureState(failure, true)).toBe("degraded");
  expect(remoteSyncFailureState(new Error("opaque provider error"), false)).toBe("degraded");
});
