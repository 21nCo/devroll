import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { runCli } from "../../src/cli/index.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { findRemoteRuntime, writeReceipt } from "../../src/core/runtime.js";
import type { LifecycleReceipt } from "../../src/core/types.js";
import { tailRemoteLogs } from "../../src/remote/command.js";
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


it.each([
  [["one\ntw", "o\nthree\n"], 1, "three\n"],
  [["one\n", "\nlast"], 2, "\nlast"],
  [["three\n"], 0, ""],
] as const)("tails complete lines across log chunks", (chunks, tail, expected) => {
  expect(tailRemoteLogs(chunks, tail)).toBe(expected);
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
