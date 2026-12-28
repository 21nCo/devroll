import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { writeReceipt } from "../../src/core/runtime.js";
import type { LifecycleReceipt } from "../../src/core/types.js";
import { recoverRemote, stopRemote } from "../../src/remote/command.js";
import { machineInUse, readRecoveryClaim, recordMachineClaim } from "../../src/remote/receipt.js";

const mocks = vi.hoisted(() => ({
  stopByOperation: vi.fn(), removeInstance: vi.fn(), stopGroup: vi.fn(), registration: vi.fn(), close: vi.fn(),
}));
vi.mock("@runfn/ssh", () => ({ ssh: () => ({ close: mocks.close, stopByOperation: mocks.stopByOperation }) }));
vi.mock("@runfn/core", () => ({ runfn: () => ({
  capabilities: () => ({ persistent: true, privateForward: true, supervisedService: true, workspaceApply: true, exec: true }),
}) }));
vi.mock("../../src/proxy/index.js", async (original) => ({
  ...await original<typeof import("../../src/proxy/index.js")>(),
  CaddyProxyController: class { removeInstance = mocks.removeInstance; },
}));
vi.mock("../../src/remote/machines.js", async (original) => ({
  ...await original<typeof import("../../src/remote/machines.js")>(),
  readRegisteredMachine: mocks.registration,
}));
vi.mock("../../src/processes/index.js", async (original) => ({
  ...await original<typeof import("../../src/processes/index.js")>(),
  stopProcessGroup: mocks.stopGroup,
}));

let directory: string;
let receipt: LifecycleReceipt;
let stateDir: string;
const instanceId = "000000000001";
const machine = "test-host";
const reservation = "test-create";
const registration = "test-registration";
const date = "2026-12-29T00:00:00.000Z";
const announce = vi.fn();

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.registration.mockResolvedValue({ name: machine, revision: registration });
  mocks.removeInstance.mockResolvedValue(undefined);
  mocks.close.mockResolvedValue(undefined);
  directory = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-remote-recover-")));
  stateDir = path.join(directory, "state");
  const root = path.join(directory, "checkout");
  receipt = {
    version: 1, projectId: "test-project", instanceId, profile: "default", root, stateDir,
    runtimeDir: path.join(root, ".devfn", "instances", instanceId),
    startedAt: date, updatedAt: date, state: "starting", invocationId: "test-invocation",
    allocations: [], processes: [], services: [], routes: [], urls: {}, environmentOutputs: [],
    remote: { machine, registration, manifest: path.join(root, "devroll.config.json"),
      operationId: reservation, generation: 0, createRequested: true },
  };
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it("stops an ambiguous create without consulting the active machine list", async () => {
  await mkdir(receipt.root);
  receipt.instanceId = (await resolveInstanceIdentity(receipt.projectId, receipt.root)).instanceId;
  receipt.runtimeDir = path.join(receipt.root, ".devfn", "instances", receipt.instanceId);
  await mkdir(receipt.runtimeDir, { recursive: true });
  await writeReceipt(receipt);
  await recordMachineClaim(stateDir, receipt);

  await expect(stopRemote(receipt, stateDir)).resolves.toMatchObject({ ok: true, state: "stopped" });
  expect(mocks.stopByOperation).toHaveBeenCalledWith(reservation, undefined);
  expect(await machineInUse(stateDir, machine)).toBe(false);
});

it("announces checkout-loss recovery before it stops anything and keeps the claim until retry succeeds", async () => {
  await recordMachineClaim(stateDir, receipt, "Test project");
  const stderr = vi.fn();
  const cli = () => runCli(["machine", "recover", instanceId, "--state-dir", stateDir, "--json"],
    { cwd: directory, stdout: vi.fn(), stderr });
  mocks.stopByOperation.mockRejectedValueOnce(new Error("unconfirmed stop"));
  expect(await cli()).toBe(1);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`"Test project" on "${machine}" from ${JSON.stringify(receipt.root)}`));
  expect(stderr.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopByOperation.mock.invocationCallOrder[0]!);
  expect(mocks.removeInstance).not.toHaveBeenCalled();
  expect(await machineInUse(stateDir, machine)).toBe(true);

  const retained = "/home/test-user/.runfn/00000000000000000000000000000001";
  mocks.stopByOperation.mockResolvedValue(retained);
  expect(await cli()).toBe(0);
  expect(mocks.stopByOperation).toHaveBeenCalledWith(reservation, { keepFiles: true });
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`rm -r -- '${retained}'`));
  expect(mocks.removeInstance).toHaveBeenCalledWith(instanceId);
  expect(await machineInUse(stateDir, machine)).toBe(false);
  expect(await cli()).toBe(1);
  expect(mocks.stopByOperation).toHaveBeenCalledTimes(2);
});

it.each([
  ["a present checkout", "still exists"],
  ["a missing parent", "parent folder"],
  ["a changed registration", "registration could not be verified"],
  ["a stale helper identity", "unverified helper identity"],
  ["a legacy claim", "lacks recovery details"],
])("refuses to stop for %s", async (scenario, message) => {
  if (scenario === "a present checkout") await mkdir(receipt.root);
  if (scenario === "a missing parent") receipt.root = path.join(receipt.root, "missing");
  if (scenario === "a changed registration") mocks.registration.mockResolvedValue({ name: machine, revision: "test-new-registration" });
  if (scenario === "a stale helper identity") {
    receipt.remote!.controller = { pid: 123, birthSignature: "test-old-helper", startedAt: date };
    mocks.stopGroup.mockRejectedValue(new Error("unverified helper identity"));
  }
  await recordMachineClaim(stateDir, receipt);
  if (scenario === "a legacy claim") {
    await writeFile(path.join(stateDir, "remote-active", instanceId + ".json"), JSON.stringify({ machine, reservation }));
  }

  await expect(recoverRemote(stateDir, instanceId, announce)).rejects.toThrow(message);
  if (scenario === "a stale helper identity") expect(mocks.stopGroup).toHaveBeenCalledWith(receipt.remote!.controller, expect.any(String), 5000);
  expect(mocks.stopByOperation).not.toHaveBeenCalled();
  expect(mocks.removeInstance).not.toHaveBeenCalled();
  expect(await machineInUse(stateDir, machine)).toBe(true);
});

it("publishes the complete claim while the helper identity is recorded", async () => {
  await recordMachineClaim(stateDir, receipt);
  const controller = { pid: 123, birthSignature: "test-helper", startedAt: date };
  receipt.remote!.controller = controller;
  const [, ...reads] = await Promise.all([
    recordMachineClaim(stateDir, receipt), ...Array.from({ length: 10 }, () => readRecoveryClaim(stateDir, instanceId)),
  ]);
  for (const claim of reads) {
    expect(claim).toMatchObject({ machine, reservation, ownership: { root: receipt.root, registration } });
    if (claim.ownership.controller) expect(claim.ownership.controller).toEqual(controller);
  }
  expect((await readRecoveryClaim(stateDir, instanceId)).ownership.controller).toEqual(controller);
});
