import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index.js";
import { validateDevFnConfig } from "../../src/config/index.js";
import { withProjectFolders } from "../../src/config/host-programs.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { readStableRemoteReceipt, writeReceipt } from "../../src/core/runtime.js";
import { withInstanceLifecycleLock } from "../../src/core/outputs.js";
import type { LifecycleReceipt } from "../../src/core/types.js";
import { FilePortRegistry, requestedProxySettings, withFileLock, writeLocalNameClaims } from "../../src/ports/index.js";
import { processBirthSignature } from "../../src/processes/index.js";
import { remoteProfile } from "../../src/remote/profile.js";
import { recoverRemote, remoteProvider, startRemote, stopRemote } from "../../src/remote/command.js";
import type { RegisteredMachine } from "../../src/remote/machines.js";
import { machineInUse, readRecoveryClaim, recordMachineClaim, withMachineClaimLock } from "../../src/remote/receipt.js";

const mocks = vi.hoisted(() => ({
  stopByOperation: vi.fn(), removeInstance: vi.fn(), stopGroup: vi.fn(), registration: vi.fn(), close: vi.fn(),
  readSource: vi.fn(), releaseClaim: vi.fn(), ssh: vi.fn(),
  attach: vi.fn(), stop: vi.fn(),
  proxyHasSocket: vi.fn(), repairRoute: vi.fn(), restartProxy: vi.fn(), spawnRemote: vi.fn(),
  activationReady: vi.fn(), proxyListeners: vi.fn(), proxyAdmin: vi.fn(),
  processStatus: vi.fn(),
}));
vi.mock("../../src/ports/index.js", async (original) => {
  const ports = await original<typeof import("../../src/ports/index.js")>();
  return {
    ...ports,
    forwardTargetPortFor: () => 8445,
    scanListenerState: (...args: Parameters<typeof ports.scanListenerState>) =>
      mocks.proxyListeners() ?? ports.scanListenerState(...args),
    isPortAvailable: (...args: Parameters<typeof ports.isPortAvailable>) =>
      mocks.proxyListeners() ? Promise.resolve(true) : ports.isPortAvailable(...args),
    requestProxyAdmin: (...args: Parameters<typeof ports.requestProxyAdmin>) =>
      mocks.proxyAdmin() ?? ports.requestProxyAdmin(...args),
  };
});
vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, spawn: (...args: Parameters<typeof childProcess.spawn>) => {
    const command = args[1];
    if (Array.isArray(command) && command[0]?.endsWith("/remote/runner.js")) mocks.spawnRemote(command);
    return childProcess.spawn(...args);
  } };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, async unlink(file: string) {
    if (path.basename(path.dirname(file)) === "remote-active") mocks.releaseClaim(file);
    return fs.unlink(file);
  } };
});
vi.mock("../../src/remote/source.js", () => ({ readRemoteSource: mocks.readSource }));
vi.mock("@runfn/ssh", () => ({ ssh: (settings: unknown) => {
  return { close: mocks.close, stopByOperation: mocks.stopByOperation, ...mocks.ssh(settings) };
} }));
vi.mock("@runfn/core", () => ({ runfn: () => ({
  capabilities: () => ({ persistent: true, privateForward: true, supervisedService: true, workspaceApply: true, exec: true }),
  machines: { attach: mocks.attach, stop: mocks.stop },
}) }));
vi.mock("../../src/proxy/index.js", async (original) => ({
  ...await original<typeof import("../../src/proxy/index.js")>(),
  CaddyProxyController: class {
    removeInstance = mocks.removeInstance;
    remoteRouteUsesSocket = mocks.proxyHasSocket;
    repairRemoteRoute = mocks.repairRoute;
    restartIfStopped = mocks.restartProxy;
    assertActivationReady = mocks.activationReady;
    async assertRouteOwnershipAvailable() {}
  },
}));
vi.mock("../../src/remote/machines.js", async (original) => ({
  ...await original<typeof import("../../src/remote/machines.js")>(),
  readRegisteredMachine: mocks.registration,
}));
vi.mock("../../src/processes/index.js", async (original) => {
  const processes = await original<typeof import("../../src/processes/index.js")>();
  return {
    ...processes,
    stopProcessGroup: mocks.stopGroup,
    processIdentityStatus: (...args: Parameters<typeof processes.processIdentityStatus>) =>
      mocks.processStatus(...args) ?? processes.processIdentityStatus(...args),
  };
});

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

it.skipIf(process.platform === "win32")("passes only installed OpenSSH paths that the provider accepts", async () => {
  const checkoutBin = path.join(receipt.root, "bin");
  const unsupportedBin = path.join(directory, "bin$tools");
  const installedBin = path.join(directory, "bin");
  for (const bin of [checkoutBin, unsupportedBin, installedBin]) {
    await mkdir(bin, { recursive: true });
    for (const tool of ["ssh", "ssh-keyscan"]) await writeFile(path.join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  const search = [checkoutBin, unsupportedBin, installedBin].join(path.delimiter);
  vi.stubEnv("PATH", search);
  try {
    const provider = await withProjectFolders([receipt.root], () => remoteProvider({ name: machine } as RegisteredMachine));
    await provider.close();
    expect(mocks.ssh).toHaveBeenCalledWith(expect.objectContaining({
      sshPath: path.join(installedBin, "ssh"),
      sshKeyscanPath: path.join(installedBin, "ssh-keyscan"),
      searchPath: installedBin,
    }));
    expect(process.env.PATH).toBe(search);
  } finally { vi.unstubAllEnvs(); }
});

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

async function previewConfig() {
  const { root } = receipt;
  const config = validateDevFnConfig({
    version: 1,
    project: { id: receipt.projectId },
    ports: { app: {} },
    processes: { web: { adapter: "command", command: ["node", "preview.mjs"], ports: ["app"] } },
    hostnames: { web: { target: "app", tls: "internal" } },
    profiles: { default: { processes: ["web"], proxy: true, remote: {
      process: "web", port: "app", install: "frozen-lockfile",
    } } },
  });
  const manifest = path.join(root, "devroll.config.json");
  await mkdir(root);
  await Promise.all([
    writeFile(manifest, JSON.stringify(config)),
    writeFile(path.join(root, "package.json"), '{}'),
    writeFile(path.join(root, "package-lock.json"), '{}'),
  ]);
  return { config, manifest };
}

it.each([false, true])("refuses a held remote address before reading source (after stop: %s)", async (stopped) => {
  const { root } = receipt;
  const { config, manifest } = await previewConfig();
  if (stopped) {
    receipt.instanceId = (await resolveInstanceIdentity(receipt.projectId, root)).instanceId;
    receipt.runtimeDir = path.join(root, ".devfn", "instances", receipt.instanceId);
    await mkdir(receipt.runtimeDir, { recursive: true });
    await writeReceipt({ ...receipt, state: "stopped", localNames: { web: "shop" } });
  }
  const holder = path.join(directory, "another-checkout");
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  await registry.reserve({
    projectId: "other-project", instanceId: "test-holder", invocationId: "test-owner", profile: "default",
    requests: [], initialState: "ready", owners: [{ node: "web", process: {
      pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, recordedAt: new Date().toISOString(),
    } }],
  });
  await writeLocalNameClaims(stateDir, [{ hostname: "shop-remote.localhost", instanceId: "test-holder", invocationId: "test-owner", holder }]);
  mocks.readSource.mockRejectedValue(new Error("Startup reached the source scan without checking ownership."));
  await expect(startRemote({ cwd: root, stateDir, config, manifest, machine, localNames: stopped ? {} : { "": "shop" },
    signal: AbortSignal.timeout(4_000) }))
    .rejects.toThrow(`shop-remote.localhost is held by the DevFn lifecycle in ${holder}`);
  expect(mocks.readSource).not.toHaveBeenCalled();
});

async function prepareFailedPreview() {
  const inputs = await previewConfig();
  receipt.instanceId = (await resolveInstanceIdentity(receipt.projectId, receipt.root)).instanceId;
  receipt.runtimeDir = path.join(receipt.root, ".devfn", "instances", receipt.instanceId);
  receipt.state = "failed";
  receipt.remote!.reason = "The remote app failed to start.";
  return { ...inputs, cwd: receipt.root, stateDir, machine, localNames: {} };
}

async function recordEndedPreview(profile = "default") {
  receipt.profile = profile;
  receipt.remote!.ref = { provider: "ssh", id: "test-allocation" };
  receipt.remote!.expiresAt = Date.parse(date);
  await writeReceipt(receipt);
  await recordMachineClaim(stateDir, receipt);
  mocks.attach.mockResolvedValue({ expiresAt: Date.parse(date) });
}

it.skipIf(process.platform === "win32")("closes the verification connection before starting a replacement that fails", async () => {
  const inputs = await prepareFailedPreview();
  await recordEndedPreview();
  const sourceReached = Promise.withResolvers<void>();
  const connectionClosed = Promise.withResolvers<void>();
  let closed = false;
  const close = vi.fn(async () => {
    await Promise.race([sourceReached.promise, sleep(300)]);
    closed = true;
    connectionClosed.resolve();
  });
  mocks.ssh.mockReturnValueOnce({ close });
  const order: boolean[] = [];
  mocks.readSource.mockImplementation(async () => {
    order.push(closed);
    sourceReached.resolve();
    await connectionClosed.promise;
    throw new Error("Replacement source failed");
  });

  await expect(startRemote(inputs)).rejects.toThrow("Replacement source failed");
  expect(close).toHaveBeenCalledOnce();
  expect(order).toEqual([true]);
});

it.skipIf(process.platform === "win32").each(["expired", "missing"])(
  "checks the new profile before clearing a preview marked %s with a removed profile", async (status) => {
    const inputs = await prepareFailedPreview();
    await recordEndedPreview("removed");
    if (status === "missing") mocks.attach.mockRejectedValue(Object.assign(new Error("Missing"), { code: "NOT_FOUND" }));
    mocks.activationReady.mockRejectedValueOnce(new Error("New profile's proxy port is held"));
    mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached replacement helper launch"); });

    await expect(startRemote(inputs)).rejects.toThrow("New profile's proxy port is held");
    expect(mocks.attach).toHaveBeenCalledWith(receipt.remote!.ref);
    expect(mocks.attach.mock.invocationCallOrder[0]).toBeLessThan(mocks.activationReady.mock.invocationCallOrder[0]!);
    expect(mocks.removeInstance).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(await machineInUse(stateDir, machine)).toBe(true);

    await expect(startRemote({ ...inputs, ...(status === "missing" && { profile: "default" }) }))
      .rejects.toThrow("Reached replacement helper launch");
    expect(mocks.activationReady).toHaveBeenCalledTimes(2);
    expect(mocks.activationReady.mock.invocationCallOrder[1]).toBeLessThan(mocks.stop.mock.invocationCallOrder[0]!);
    expect(await readStableRemoteReceipt(receipt.root, "default")).toMatchObject({ profile: "default", state: "starting" });
  },
);

it.skipIf(process.platform === "win32").each([
  { status: "expired", oldProfile: "removed", profile: "default", names: {}, expected: {} },
  { status: "missing", oldProfile: "removed", profile: undefined, names: {}, expected: {} },
  { status: "expired", oldProfile: "default", profile: undefined, names: {}, expected: { web: "old-review" } },
  { status: "expired", oldProfile: "removed", profile: "default", names: { web: "new-review" }, expected: { web: "new-review" } },
])("selects names for a $status preview from $oldProfile with profile $profile and names $names",
  async ({ status, oldProfile, profile, names, expected }) => {
    const inputs = await prepareFailedPreview();
    receipt.localNames = { web: "old-review" };
    await recordEndedPreview(oldProfile);
    if (status === "missing") mocks.attach.mockRejectedValue(Object.assign(new Error("Missing"), { code: "NOT_FOUND" }));
    mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached replacement helper launch"); });

    await expect(startRemote({ ...inputs, profile, localNames: names })).rejects.toThrow("Reached replacement helper launch");
    expect((await readStableRemoteReceipt(receipt.root, "default"))?.localNames).toEqual(expected);
  },
);

it.each(["stopped", "changed registration"])("does not inherit another profile's names after %s", async (status) => {
  const inputs = await prepareFailedPreview();
  receipt.profile = "removed";
  receipt.localNames = { web: "old-review" };
  receipt.remote!.createRequested = false;
  if (status === "stopped") receipt.state = "stopped";
  else mocks.registration.mockResolvedValue({ name: machine, revision: "test-corrected-registration" });
  await writeReceipt(receipt);
  mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached replacement helper launch"); });

  await expect(startRemote({ ...inputs, profile: "default" })).rejects.toThrow("Reached replacement helper launch");
  expect((await readStableRemoteReceipt(receipt.root, "default"))?.localNames).toEqual({});
});

it.each(["first start", "reconnect"])("refuses a foreign holder of port 8445 on %s", async (mode) => {
  const inputs = await prepareFailedPreview();
  if (mode === "reconnect") {
    receipt.remote!.controller = {
      pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: date,
    };
    await writeReceipt(receipt);
  }
  const { CaddyProxyController: RealProxy } = await vi.importActual<typeof import("../../src/proxy/index.js")>("../../src/proxy/index.js");
  const proxy = new RealProxy(stateDir);
  proxy.available = async () => true;
  mocks.activationReady.mockImplementation(proxy.assertActivationReady.bind(proxy));
  mocks.proxyListeners.mockReturnValue({
    listeners: [{ protocol: "tcp", port: 8445, pid: 123, process: "test-listener", host: "*" }],
    inspection: { tcp: true, udp: true, docker: false },
  });
  mocks.readSource.mockRejectedValue(new Error("Reached source copy without checking port 8445"));

  await expect(startRemote({ ...inputs, signal: AbortSignal.timeout(3_000) })).rejects.toMatchObject({
    code: "DEVFN_PROXY_OWNERSHIP_CONFLICT",
    message: expect.stringContaining("port 8445 is occupied by another process held by pid 123 (test-listener)"),
  });
  expect(mocks.spawnRemote).not.toHaveBeenCalled();
  expect(mocks.proxyHasSocket).not.toHaveBeenCalled();
  expect(mocks.repairRoute).not.toHaveBeenCalled();
  expect(mocks.restartProxy).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("starts the remote helper beside Devroll's running proxy on port 8445", async () => {
  const inputs = await prepareFailedPreview();
  const { CaddyProxyController: RealProxy } = await vi.importActual<typeof import("../../src/proxy/index.js")>("../../src/proxy/index.js");
  const tools = path.join(directory, "bin");
  await mkdir(tools);
  await writeFile(path.join(tools, "caddy"), '#!/bin/sh\ncase "$1" in version|validate) exit 0;; *) exit 1;; esac\n', { mode: 0o700 });
  const proxy = new RealProxy(stateDir, undefined, undefined, undefined, undefined, { env: { PATH: tools } });
  mocks.activationReady.mockImplementation(proxy.assertActivationReady.bind(proxy));
  const ports = requestedProxySettings({});
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({
    pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports,
  }));
  mocks.proxyListeners.mockReturnValue({
    listeners: [ports.adminPort, ports.httpPort, ports.httpsPort, 8445].map((port) => ({
      protocol: "tcp", port, pid: process.pid, process: "caddy", host: "*",
    })),
    inspection: { tcp: true, udp: true, docker: false },
  });
  mocks.proxyAdmin.mockResolvedValue({ status: 200 });
  mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached helper launch beside owned Caddy"); });

  await expect(startRemote(inputs)).rejects.toThrow("Reached helper launch beside owned Caddy");
  expect(mocks.activationReady).toHaveBeenCalledOnce();
});

it("reports the original app failure after a second up instead of waiting for its timeout", async () => {
  const inputs = await prepareFailedPreview();
  receipt.remote!.controller = {
    pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: new Date().toISOString(),
  };
  await writeReceipt(receipt);
  const refresh = path.join(receipt.runtimeDir, "remote-refresh.json");
  const start = startRemote({ ...inputs, signal: AbortSignal.timeout(2_000) });
  const acknowledge = async () => {
    await expect.poll(() => readFile(refresh, "utf8").catch(() => undefined), { timeout: 1_500 }).toBeTypeOf("string");
    receipt.remote!.lastRefreshId = JSON.parse(await readFile(refresh, "utf8")).operationId;
    await writeReceipt(receipt);
  };
  await Promise.all([
    expect(start).resolves.toMatchObject({ ok: false, state: "failed", remote: { reason: receipt.remote!.reason } }),
    acknowledge(),
  ]);
});

it("launches another helper when the recorded helper exits during the source scan", async () => {
  const inputs = await prepareFailedPreview();
  const controller = { pid: 2_147_483_647, birthSignature: "test-helper", startedAt: date };
  receipt.remote!.controller = controller;
  await writeReceipt(receipt);
  let status = "running";
  mocks.processStatus.mockImplementation((pid) => pid === controller.pid ? Promise.resolve(status) : undefined);
  mocks.readSource.mockImplementation(async () => { status = "exited"; });
  mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached replacement helper launch"); });

  await expect(startRemote({ ...inputs, signal: AbortSignal.timeout(1_000) })).rejects.toThrow("Reached replacement helper launch");
  expect(mocks.activationReady).toHaveBeenCalledExactlyOnceWith(
    expect.any(Array), receipt.instanceId, expect.any(AbortSignal), { reuseProxySettings: true });
  expect(mocks.stopGroup).not.toHaveBeenCalled();
  await expect(readFile(path.join(receipt.runtimeDir, "remote-refresh.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["running", "exited", "unverified"] as const)(
  "rechecks an unreadable helper that is %s after the source scan", async (afterScan) => {
    const inputs = await prepareFailedPreview();
    const controller = { pid: 2_147_483_647, birthSignature: "test-helper", startedAt: date };
    receipt.remote!.controller = controller;
    await writeReceipt(receipt);
    let status: typeof afterScan = "unverified";
    mocks.processStatus.mockImplementation((pid) => pid === controller.pid ? Promise.resolve(status) : undefined);
    mocks.readSource.mockImplementation(async () => { status = afterScan; });
    mocks.spawnRemote.mockImplementation(() => { throw new Error("Reached replacement helper launch"); });

    const start = startRemote({ ...inputs, signal: AbortSignal.timeout(3_000) });
    if (afterScan === "running") {
      const acknowledge = async () => {
        const refresh = path.join(receipt.runtimeDir, "remote-refresh.json");
        await expect.poll(() => readFile(refresh, "utf8").catch(() => undefined), { timeout: 2_000 }).toBeTypeOf("string");
        receipt.remote!.lastRefreshId = JSON.parse(await readFile(refresh, "utf8")).operationId;
        await writeReceipt(receipt);
      };
      await Promise.all([
        expect(start).resolves.toMatchObject({ ok: false, state: "failed", remote: { controller } }),
        acknowledge(),
      ]);
    } else if (afterScan === "exited") {
      await expect(start).rejects.toThrow("Reached replacement helper launch");
    } else {
      await expect(start).rejects.toThrow("Retry devroll up");
      expect((await readStableRemoteReceipt(receipt.root, "default"))?.remote?.controller).toEqual(controller);
    }
    expect(mocks.activationReady).toHaveBeenCalledExactlyOnceWith(
      expect.any(Array), receipt.instanceId, expect.any(AbortSignal), { reuseProxySettings: false });
    expect(mocks.activationReady.mock.invocationCallOrder[0]).toBeLessThan(mocks.readSource.mock.invocationCallOrder[0]!);
    expect(mocks.spawnRemote).toHaveBeenCalledTimes(afterScan === "exited" ? 1 : 0);
    expect(mocks.stopGroup).not.toHaveBeenCalled();
  },
);

/** A live helper whose private route is recorded, and the start that waits for it. */
async function startWithPrivateRoute(signal: AbortSignal) {
  const inputs = await prepareFailedPreview();
  const identity = await resolveInstanceIdentity(receipt.projectId, receipt.root);
  const preview = await remoteProfile(inputs.config, receipt.root, inputs.manifest, undefined, {}, identity);
  receipt.localNames = preview.names;
  receipt.routes = [{ id: receipt.instanceId + ":web", instanceId: receipt.instanceId, tls: "internal", updatedAt: date,
    hostname: preview.hostname, targetHost: "127.0.0.1", targetPort: 1, remotePreview: true,
    remoteSocket: "/tmp/devroll-gates-0/gate-abcdef/http.sock" }];
  receipt.remote!.controller = {
    pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: new Date().toISOString(),
  };
  await writeReceipt(receipt);
  const refresh = path.join(receipt.runtimeDir, "remote-refresh.json");
  const start = startRemote({ ...inputs, localNames: receipt.localNames, signal });
  const acknowledge = async () => {
    await expect.poll(() => readFile(refresh, "utf8").catch(() => undefined), { timeout: 2_000 }).toBeTypeOf("string");
    receipt.state = "ready";
    receipt.remote!.lastRefreshId = JSON.parse(await readFile(refresh, "utf8")).operationId;
    await writeReceipt(receipt);
  };
  return { start, acknowledge };
}

it.each(["stopped", "legacy"])("checks the private route before reporting ready with a %s local proxy", async (proxyState) => {
  mocks.proxyHasSocket.mockResolvedValueOnce(proxyState === "legacy" ? false : undefined).mockResolvedValue(true);
  const { start, acknowledge } = await startWithPrivateRoute(AbortSignal.timeout(3_000));
  await Promise.all([expect(start).resolves.toMatchObject({ ok: true, state: "ready" }), acknowledge()]);
  expect(proxyState === "legacy" ? mocks.repairRoute : mocks.restartProxy).toHaveBeenCalledOnce();
  expect(mocks.proxyHasSocket).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform === "win32").each([
  "running", "running without Caddy", "running without Caddy with a held port",
  "running with failed validation", "stopped", "stopped with a held port",
])(
  "preflights the recorded ports when refreshing (proxy: %s)", async (proxyState) => {
    const { CaddyProxyController: RealProxy } = await vi.importActual<typeof import("../../src/proxy/index.js")>("../../src/proxy/index.js");
    const tools = path.join(directory, "bin");
    await mkdir(tools);
    if (!proxyState.includes("without Caddy")) {
      const command = proxyState === "running with failed validation" ? '[ "$1" = version ]' : "exit 0";
      await writeFile(path.join(tools, "caddy"), `#!/bin/sh\n${command}\n`, { mode: 0o700 });
    }
    const env = { PATH: tools, HOME: directory, XDG_DATA_HOME: directory, DEVFN_PROXY_HTTP_PORT: "19440", DEVFN_PROXY_HTTPS_PORT: "19441" };
    const ports = requestedProxySettings({ DEVFN_PROXY_HTTP_PORT: "19442", DEVFN_PROXY_HTTPS_PORT: "19443" });
    const running = proxyState.startsWith("running");
    const free = !proxyState.endsWith("held port");
    const pid = running ? process.pid : 2_147_483_647;
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({
      pid, birthSignature: running ? await processBirthSignature(pid) : "test-stopped-caddy", ports,
    }));
    const listeners = (running ? [ports.adminPort, ports.httpPort, ports.httpsPort, 8445] : []).map((port) => ({
      protocol: "tcp", port, pid, process: "caddy", host: "*",
    }));
    listeners.push({ protocol: "tcp", port: free ? Number(env.DEVFN_PROXY_HTTPS_PORT) : ports.httpsPort,
      pid: 123, process: "test-listener", host: "*" });
    mocks.proxyListeners.mockReturnValue({ listeners, inspection: { tcp: true, udp: true, docker: false } });
    if (running) mocks.proxyAdmin.mockResolvedValue({ status: 200 });
    else mocks.proxyHasSocket.mockResolvedValueOnce(undefined);
    mocks.proxyHasSocket.mockResolvedValue(true);
    const proxy = new RealProxy(stateDir, undefined, undefined, undefined, undefined, { env });
    mocks.activationReady.mockImplementation(proxy.assertActivationReady.bind(proxy));

    const { start, acknowledge } = await startWithPrivateRoute(AbortSignal.timeout(3_000));
    if (free) await Promise.all([expect(start).resolves.toMatchObject({ ok: true }), acknowledge()]);
    else await expect(start).rejects.toMatchObject({
      code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining("Caddy listener port 19443 is occupied"),
    });
    expect(mocks.activationReady).toHaveBeenCalledOnce();
    expect(mocks.spawnRemote).not.toHaveBeenCalled();
    expect(mocks.restartProxy).toHaveBeenCalledTimes(!running && free ? 1 : 0);
  },
);

it.each(["routing.lock", "proxy.lock"])("ends the wait for a held %s when startup is stopped while Caddy is down", async (lock) => {
  const { CaddyProxyController } = await vi.importActual<typeof import("../../src/proxy/index.js")>("../../src/proxy/index.js");
  mocks.proxyHasSocket.mockResolvedValue(undefined);
  mocks.restartProxy.mockImplementation((options) => new CaddyProxyController(stateDir).restartIfStopped(options));
  const abort = new AbortController();
  const { start, acknowledge } = await startWithPrivateRoute(abort.signal);
  const ended = start.catch((error: unknown) => error);
  // The start takes the routing lock itself before it waits for the helper.
  await expect.poll(() => readFile(path.join(receipt.runtimeDir, "remote-refresh.json"), "utf8").catch(() => undefined),
    { timeout: 2_000 }).toBeTypeOf("string");
  await withFileLock(path.join(stateDir, lock), async () => {
    await acknowledge();
    await expect.poll(() => mocks.restartProxy.mock.calls.length, { timeout: 2_000 }).toBe(1);
    await sleep(100);
    abort.abort();
    await expect(Promise.race([ended, sleep(750, "still waiting for lock", { ref: false })]))
      .resolves.toMatchObject({ name: "AbortError" });
  });
  await ended;
});

it("starts a replacement helper with the recorded manifest when the requested path is an alias", async () => {
  const inputs = await prepareFailedPreview();
  await writeReceipt(receipt);
  const alias = path.join(receipt.root, "ignored-preview-config.json");
  await symlink(inputs.manifest, alias);
  mocks.spawnRemote.mockImplementationOnce(() => { throw new Error("Reached helper launch"); });
  await expect(startRemote({ ...inputs, manifest: alias })).rejects.toThrow("Reached helper launch");
  expect(mocks.spawnRemote.mock.calls[0]?.[0][2]).toBe(inputs.manifest);
});

it.each([false, true])("uses a corrected registration only before any create attempt (attempted: %s)", async (attempted) => {
  const inputs = await prepareFailedPreview();
  receipt.remote!.createRequested = attempted;
  await writeReceipt(receipt);
  mocks.registration.mockResolvedValue({ name: machine, revision: "test-corrected-registration" });
  mocks.readSource.mockRejectedValue(new Error("Reached source preflight"));
  await expect(startRemote(inputs)).rejects.toThrow(attempted ? "machine registration changed" : "Reached source preflight");
  expect(mocks.stopByOperation).not.toHaveBeenCalled();
});

it("keeps the controller and claim when its exited leader still has an unverified group", async () => {
  await prepareFailedPreview();
  const controller = { pid: 2_147_483_646, birthSignature: "linux:1", startedAt: date };
  receipt.remote!.controller = controller;
  await writeReceipt(receipt);
  await recordMachineClaim(stateDir, receipt);
  mocks.stopGroup.mockRejectedValueOnce(new Error("Processes remain in the remote controller's group"));
  await expect(stopRemote(receipt, stateDir)).resolves.toMatchObject({ ok: false, remote: {
    controller, cleanupPending: true, routeRemoved: true, machineStopped: true,
  } });
  expect(mocks.stopGroup).toHaveBeenCalledWith(controller, "remote preview controller", 5_000);
  expect(await readStableRemoteReceipt(receipt.root, "default")).toMatchObject({ remote: { controller } });
  expect(await machineInUse(stateDir, machine)).toBe(true);
  expect(mocks.stopByOperation).toHaveBeenCalledTimes(1);
  await expect(stopRemote((await readStableRemoteReceipt(receipt.root, "default"))!, stateDir))
    .resolves.toMatchObject({ ok: true, state: "stopped" });
  expect(mocks.stopByOperation).toHaveBeenCalledTimes(1);
});

it("retires a live legacy TCP helper before attempting to start its replacement", async () => {
  const inputs = await prepareFailedPreview();
  const controller = { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: date };
  receipt.remote!.controller = controller;
  const identity = await resolveInstanceIdentity(receipt.projectId, receipt.root);
  const preview = await remoteProfile(inputs.config, receipt.root, inputs.manifest, undefined, {}, identity);
  receipt.localNames = preview.names;
  receipt.routes = [{ id: receipt.instanceId + ":web", instanceId: receipt.instanceId, tls: "internal", updatedAt: date,
    hostname: preview.hostname, targetHost: "127.0.0.1", targetPort: 3100, remotePreview: true }];
  await writeReceipt(receipt);
  mocks.stopGroup.mockRejectedValueOnce(new Error("Reached local replacement"));
  await expect(startRemote({ ...inputs, localNames: receipt.localNames, signal: AbortSignal.timeout(1_200) }))
    .rejects.toThrow("Reached local replacement");
  expect(mocks.stopByOperation).not.toHaveBeenCalled();
});

it("retries a failed claim release through down without repeating confirmed cleanup", async () => {
  await prepareFailedPreview();
  await writeReceipt(receipt);
  await recordMachineClaim(stateDir, receipt);
  mocks.releaseClaim.mockImplementationOnce(() => { throw new Error("Cannot unlink the claim"); });
  const down = () => runCli(["down", "--state-dir", stateDir, "--json"],
    { cwd: receipt.root, stdout: vi.fn(), stderr: vi.fn() });
  expect(await down()).toBe(2);
  expect(await machineInUse(stateDir, machine)).toBe(true);
  expect(await down()).toBe(0);
  expect(await machineInUse(stateDir, machine)).toBe(false);
  expect(mocks.removeInstance).toHaveBeenCalledTimes(1);
  expect(mocks.stopByOperation).toHaveBeenCalledTimes(1);
});

/** Active leases of the recorded invocation and of another one of the same instance. */
async function reserveTwoInvocations() {
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  for (const invocationId of [receipt.invocationId, "test-other-invocation"]) {
    await registry.reserve({
      projectId: receipt.projectId, instanceId: receipt.instanceId, invocationId, profile: receipt.profile,
      requests: [{ name: "app", spec: { ephemeral: true } }],
    });
    await registry.markActive(invocationId);
  }
  return async () => Object.fromEntries((await registry.read()).allocations.map(({ invocationId, state }) => [invocationId, state]));
}

it("releases the recorded gate lease without releasing a different invocation", async () => {
  await prepareFailedPreview();
  await writeReceipt(receipt);
  const leases = await reserveTwoInvocations();
  await expect(stopRemote(receipt, stateDir)).resolves.toMatchObject({ ok: true });
  expect(await leases()).toEqual({ [receipt.invocationId]: "released", "test-other-invocation": "active" });
});

it.each(["released", "active"])("recovery leaves a newer local run's lease alone (helper lease afterwards: %s)", async (helperLease) => {
  receipt.remote!.controller = { pid: 123, birthSignature: "test-helper", startedAt: date };
  await recordMachineClaim(stateDir, receipt);
  if (helperLease === "active") { // A claim from before the invocation was recorded cannot name the helper's lease.
    const file = path.join(stateDir, "remote-active", instanceId + ".json");
    const claim = JSON.parse(await readFile(file, "utf8"));
    delete claim.ownership.invocationId;
    await writeFile(file, JSON.stringify(claim));
  }
  const leases = await reserveTwoInvocations();
  await expect(recoverRemote(stateDir, instanceId, announce)).resolves.toMatchObject({ ok: true });
  expect(await leases()).toEqual({ [receipt.invocationId]: helperLease, "test-other-invocation": "active" });
});

it.each(["recorded", "replacement", "absent"])("removes remote routes and preserves a restored local checkout (controller: %s)", async (tracked) => {
  const controller = { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: date };
  if (tracked !== "absent") receipt.remote!.controller = tracked === "recorded" ? controller : { ...controller, pid: 123 };
  await recordMachineClaim(stateDir, receipt);
  const file = path.join(stateDir, "proxy-routes.json");
  const local = { id: "local", instanceId, hostname: "local.localhost", tls: "off",
    targetPort: 4100, targetHost: "127.0.0.1", updatedAt: date };
  const remote = { ...local, id: "remote", hostname: "remote.localhost", tls: "internal",
    remotePreview: true, serviceProcess: controller };
  await writeFile(file, JSON.stringify({ version: 1, routes: [remote] }));
  mocks.stopByOperation.mockImplementationOnce(async () => {
    await mkdir(receipt.root);
    await writeFile(file, JSON.stringify({ version: 1, routes: [remote, local] }));
  });
  const { CaddyProxyController: RealProxy } = await vi.importActual<typeof import("../../src/proxy/index.js")>("../../src/proxy/index.js");
  const proxy = new RealProxy(stateDir);
  Object.assign(proxy, {
    apply: async (next: unknown) => { await writeFile(file, JSON.stringify(next)); },
  });
  mocks.removeInstance.mockImplementation(proxy.removeInstance.bind(proxy));

  await expect(recoverRemote(stateDir, instanceId, announce)).resolves.toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(file, "utf8")).routes).toEqual([local]);
});

it("keeps naming the last helper's invocation until its replacement is recorded", async () => {
  const controller = { pid: 123, birthSignature: "test-helper", startedAt: date };
  const claimed = async (invocationId: string, next?: typeof controller) => {
    await recordMachineClaim(stateDir, { ...receipt, invocationId, remote: { ...receipt.remote!, controller: next } });
    return (await readRecoveryClaim(stateDir, instanceId)).ownership;
  };
  expect(await claimed("first", controller)).toMatchObject({ controller, invocationId: "first" });
  expect(await claimed("second")).toMatchObject({ controller, invocationId: "first" });
  expect(await claimed("second", { ...controller, pid: 124 })).toMatchObject({ controller: { pid: 124 }, invocationId: "second" });
});

it.each(["runtime", "instance", "machine claim"])("ends the %s lock wait when startup expires", async (lock) => {
  const inputs = await prepareFailedPreview();
  const { root, instanceId } = receipt;
  let start: Promise<unknown> | undefined;
  const action = async () => {
    start = startRemote({ ...inputs, signal: AbortSignal.timeout(100) }).catch((error: unknown) => error);
    await expect(Promise.race([start, sleep(750, "still waiting for lock", { ref: false })]))
      .resolves.toMatchObject({ name: "TimeoutError" });
    expect(mocks.registration).not.toHaveBeenCalled();
  };
  try {
    if (lock === "machine claim") await withMachineClaimLock(stateDir, instanceId, action);
    else await withInstanceLifecycleLock(root, lock === "runtime" ? "remote-default" : instanceId, action);
  } finally { await start; }
});

it("announces checkout-loss recovery before it stops anything and keeps the claim until retry succeeds", async () => {
  receipt.remote!.controller = { pid: 123, birthSignature: "test-helper", startedAt: date };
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
  expect(mocks.removeInstance).toHaveBeenCalledWith(instanceId, { remoteOnly: true });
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
