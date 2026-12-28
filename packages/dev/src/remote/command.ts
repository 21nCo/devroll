import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveInstanceIdentity, selectRuntime } from "../core/identity.js";
import { readReceipt, readStableRemoteReceipt, secureRuntimeDirectory, writeReceipt } from "../core/runtime.js";
import { DevFnError, type LifecycleReceipt } from "../core/types.js";
import type { RouteHealthReport } from "../core/route-health.js";
import { processIdentityStatus, stopProcessGroup } from "../processes/index.js";
import type { DevFnConfig } from "../config/index.js";
import { readRegisteredMachine, withMachineRegistryLock, type RegisteredMachine } from "./machines.js";
import { remoteProfile } from "./profile.js";
import { recordMachineClaim, releaseMachineClaim, withRemoteLock, writeRemoteInput } from "./receipt.js";
import { CaddyProxyController } from "../proxy/index.js";

type StartOptions = {
  cwd: string;
  stateDir: string;
  runtime?: string;
  env?: NodeJS.ProcessEnv;
  config: DevFnConfig;
  manifest: string;
  profile?: string;
  localNames: Record<string, string>;
  machine: string;
  signal?: AbortSignal;
};

export async function remoteProvider(machine: RegisteredMachine) {
  try {
    const [{ runfn }, { ssh }] = await Promise.all([import("@runfn/core"), import("@runfn/ssh")]);
    const adapter = await ssh({ ...machine, name: "ssh", mode: "folder", isolation: "none" });
    const run = runfn({ providers: [adapter] });
    const caps = run.capabilities("ssh");
    if (![caps.persistent, caps.privateForward, caps.supervisedService, caps.workspaceApply, caps.exec].every(Boolean)) {
      await adapter.close();
      throw new DevFnError("DEVFN_REMOTE_UNSUPPORTED", `${machine.name} cannot supervise a private preview. Run devroll up locally.`);
    }
    return { run, close: () => adapter.close() };
  } catch (error) {
    if (error instanceof DevFnError) throw error;
    const code = (error as { code?: string }).code;
    const reason = code === "ERR_MODULE_NOT_FOUND" ? "The RunFn core and SSH packages are unavailable."
      : code === "HOST_KEY_MISMATCH" ? "The SSH host key did not match the registered pin."
        : code === "UNSUPPORTED" ? "The host needs the RunFn OpenSSH and Linux user-service prerequisites."
          : "The registered SSH machine could not be reached.";
    throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", reason + " Run devroll up locally.");
  }
}

async function controllerLive(receipt: LifecycleReceipt) {
  const identity = receipt.remote?.controller;
  return identity && await processIdentityStatus(identity.pid, identity.birthSignature, identity.startedAt) === "running";
}

export async function startRemote(options: StartOptions) {
  const { config, cwd, stateDir, runtime, machine, profile, signal } = options;
  const identity = await resolveInstanceIdentity(config.project.id, cwd, runtime);
  const instanceId = identity.instanceId;
  const root = await realpath(cwd);
  const manifest = path.resolve(root, path.relative(cwd, options.manifest));
  const stateRoot = await realpath(stateDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return path.resolve(stateDir);
  });
  const relativeState = path.relative(root, stateRoot);
  if (!relativeState || (!path.isAbsolute(relativeState) && relativeState !== ".." && !relativeState.startsWith(`..${path.sep}`))) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Move the Devroll state directory outside the remote checkout.");
  }
  return withRemoteLock(root, instanceId, async () => {
    let previous = await readReceipt(config, root, instanceId, selectRuntime(runtime));
    if (previous?.state === "stopped") {
      if (previous.remote) await clearPreviousRemote(previous);
      previous = null;
    }
    if (previous && !previous.remote) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime is already local. Run devroll down before selecting a machine.");
    }
    if (previous?.remote && (previous.remote.machine !== machine || previous.remote.cleanupPending ||
      (profile !== undefined && profile !== previous.profile))) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime holds a different machine or has pending cleanup. Run devroll down first.");
    }
    const registered = await readRegisteredMachine(stateDir, machine);
    if (!registered) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown machine ${machine}. Run devroll dev machine list.`);
    if (previous?.remote && previous.remote.registration !== registered.revision) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime's machine registration changed. Restore it before recovering or stopping the runtime.");
    }
    if (previous?.remote?.ref && (previous.remote.notFound ||
      previous.remote.expiresAt !== undefined && previous.remote.expiresAt <= Date.now())) {
      const ended = await stopRemoteLocked(previous, stateDir);
      if (!ended.ok) throw new DevFnError("DEVFN_REMOTE_STOP_UNCONFIRMED", ended.cleanup.errors[0]!);
      await clearPreviousRemote(previous);
      previous = null;
    }
    const names = Object.keys(options.localNames).length ? options.localNames : previous?.localNames ?? {};
    const preview = await remoteProfile(config, root, manifest, profile ?? previous?.profile, names, identity);
    if (previous?.remote && JSON.stringify(previous.localNames ?? {}) !== JSON.stringify(preview.names)) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "A live remote runtime already owns a local address. Run devroll down before renaming it.");
    }
    const { readRemoteSource } = await import("./source.js");
    await readRemoteSource(root, { runtimeDir: config.runtimeDir, signal });
    signal?.throwIfAborted();
    const authorization = randomUUID();
    if (previous?.remote && await controllerLive(previous)) {
      await writeRemoteInput(path.join(previous.runtimeDir, "remote-refresh.json"), { operationId: authorization });
      return waitForRemote(config, previous, authorization, signal);
    }
    const runtimeDir = await secureRuntimeDirectory(config, root, instanceId);
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const receipt: LifecycleReceipt = {
      ...(previous ?? {
        version: 1, projectId: config.project.id, instanceId, ...(identity.runtime && { runtime: identity.runtime }),
        profile: preview.plan.profile, root, runtimeDir, stateDir, startedAt: now,
        allocations: [], processes: [], services: [], routes: [], urls: {}, environmentOutputs: [],
        remote: { machine, registration: registered.revision, manifest, operationId: randomUUID(), generation: 0, process: preview.processName },
      }),
      invocationId: authorization,
      updatedAt: now,
      state: "starting",
      remote: previous?.remote ? { ...previous.remote, controller: undefined, reason: undefined }
        : { machine, registration: registered.revision, manifest, operationId: randomUUID(), generation: 0, process: preview.processName },
      localNames: preview.names,
    };
    await withMachineRegistryLock(stateDir, async () => {
      if ((await readRegisteredMachine(stateDir, machine))?.revision !== registered.revision) {
        throw new DevFnError("DEVFN_RUNTIME_INVALID", "The machine registration changed during startup.");
      }
      await recordMachineClaim(stateDir, receipt);
    });
    await writeReceipt(receipt);
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./runner.js", import.meta.url)), root, manifest, stateDir, instanceId,
      selectRuntime(runtime), authorization,
    ], {
      cwd: root, env: options.env, detached: process.platform !== "win32", stdio: "ignore", windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
    try {
      return await waitForRemote(config, receipt, authorization, signal);
    } catch (error) {
      if (signal?.aborted && !previous) {
        const current = await readStableRemoteReceipt(root, selectRuntime(runtime));
        if (current?.invocationId === authorization) await stopRemoteLocked(current, stateDir);
      }
      throw error;
    }
  }, signal);
}

async function waitForRemote(config: DevFnConfig, receipt: LifecycleReceipt, authorization: string, signal?: AbortSignal) {
  const deadline = Date.now() + 110_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const current = await readReceipt(config, receipt.root, receipt.instanceId, receipt.runtime);
    if (current?.remote?.lastRefreshId === authorization && current.state === "ready") {
      return { ok: true, ...current, routes: routeReports(current) };
    }
    if (current?.invocationId === authorization && current.state === "failed") return { ok: false, ...current };
    await sleep(100, undefined, { signal });
  }
  throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The remote preview has not confirmed readiness. Check devroll ps.");
}

/** The route lines of status, in the shape a local runtime reports. */
function routeReports(receipt: LifecycleReceipt, state = receipt.state, reason = receipt.remote?.reason): RouteHealthReport[] {
  return receipt.routes.map(({ id, hostname }) => ({
    name: id.slice(receipt.instanceId.length + 1), hostname, health: state === "ready" ? "healthy" : "unhealthy",
    message: state === "ready" ? "connected to the other machine" : reason ?? `the preview is ${state}`,
  }));
}

/** A killed helper cannot write its end, so the next reader records it. */
async function recordEndedController(receipt: LifecycleReceipt, reason: string) {
  await withRemoteLock(receipt.root, receipt.instanceId, async () => {
    const current = await readStableRemoteReceipt(receipt.root, selectRuntime(receipt.runtime));
    if (current?.state !== "ready" || current.invocationId !== receipt.invocationId || await controllerLive(current)) return;
    await writeReceipt({ ...current, state: "degraded", updatedAt: new Date().toISOString(), remote: { ...current.remote!, reason } });
  }).catch(() => {}); // Another command holds the runtime and records its own result.
}

export async function remoteStatus(receipt: LifecycleReceipt) {
  const remote = receipt.remote!;
  const expired = remote.expiresAt !== undefined && remote.expiresAt <= Date.now();
  const live = !expired && await controllerLive(receipt);
  const state = live || receipt.state === "failed" ? receipt.state : "degraded";
  const reason = expired ? `Preview expired. Run devroll up --on ${remote.machine}.`
    : !live && state !== "failed" && !remote.cleanupPending ? `Preview paused. Run devroll up --on ${remote.machine} to reconnect.` : remote.reason;
  if (!live && receipt.state === "ready" && reason) await recordEndedController(receipt, reason);
  return { ...receipt, state, ok: state === "ready", remote: { ...remote, reason }, routes: routeReports(receipt, state, reason),
    ...(remote.process && { processes: [{ name: remote.process, state: state === "ready" ? "running" : state }] }) };
}

export async function remoteLogs(receipt: LifecycleReceipt, tail = 100, name?: string) {
  const remote = receipt.remote!;
  const selected = remote.process ?? remote.machine;
  if (name && name !== selected) return { ok: true, runtime: receipt.runtime ?? null, logs: {} };
  const registered = await readRegisteredMachine(receipt.stateDir!, remote.machine);
  if (!registered || registered.revision !== remote.registration || !remote.ref) {
    throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "Cannot read the remote logs from this receipt.");
  }
  const { run, close } = await remoteProvider(registered);
  try {
    const machine = await run.machines.attach(remote.ref);
    const lines = [];
    if (tail) {
      for await (const line of machine.service?.logs({ signal: AbortSignal.timeout(20_000) }) ?? []) lines.push(line.text);
    }
    return { ok: true, runtime: receipt.runtime ?? null, logs: { [selected]: tail ? lines.slice(-tail).join("") : "" } };
  } finally { await close(); }
}

async function clearPreviousRemote(receipt: LifecycleReceipt) {
  for (const name of ["remote-source.json", "remote-settings.json", "remote-refresh.json"]) {
    await unlink(path.join(receipt.runtimeDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (receipt.stateDir) await releaseMachineClaim(receipt.stateDir, receipt);
}

export async function stopRemote(receipt: LifecycleReceipt, stateDir: string) {
  const { instanceId, root, remote } = receipt;
  return withRemoteLock(root, instanceId, async () => {
    const current = await readStableRemoteReceipt(root, selectRuntime(receipt.runtime));
    if (!current?.remote) return { ok: true, alreadyStopped: true, state: "stopped", runtime: selectRuntime(receipt.runtime) };
    if (current.remote.operationId !== remote?.operationId) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "The remote runtime changed. Run devroll down again.");
    }
    return stopRemoteLocked(current, stateDir);
  });
}

async function stopRemoteLocked(current: LifecycleReceipt, stateDir: string) {
  const { instanceId } = current;
  const target = current.remote!;
  if (target.controller && await controllerLive(current)) {
    await stopProcessGroup(target.controller, "remote preview controller", 5000);
  }
  const proxy = new CaddyProxyController(stateDir);
  await proxy.removeInstance(instanceId);
  const registered = await readRegisteredMachine(stateDir, target.machine);
  const expiry = new Date(target.expiresAt ?? NaN);
  const deadline = Number.isNaN(expiry.getTime()) ? "unconfirmed" : expiry.toISOString();
  let stopped = !target.createRequested && !target.ref;
  if (!stopped && registered && registered.revision === target.registration) {
    try {
      const { run, close } = await remoteProvider(registered);
      try {
        const found = target.ref ?? (await run.machines.list()).find((record) =>
          record.metadata?.devrollInstance === instanceId && record.metadata.devrollInvocation === target.operationId);
        if (found) {
          await run.machines.stop(found);
          stopped = true;
        }
      } finally { await close(); }
    } catch { /* Preserve the reference for another verified stop attempt. */ }
  }
  const now = new Date().toISOString();
  const reason = `Stop unconfirmed. Retry devroll down. Machine expiry: ${deadline}.`;
  const next: LifecycleReceipt = {
    ...current, state: stopped ? "stopped" : "degraded", updatedAt: now, routes: [], urls: {},
    remote: { ...target, controller: undefined, cleanupPending: stopped ? undefined : true, reason: stopped ? undefined : reason },
    ...(!stopped && { error: { code: "DEVFN_REMOTE_STOP_UNCONFIRMED", message: reason } }),
  };
  await writeReceipt(next);
  if (stopped) await releaseMachineClaim(stateDir, next);
  return { ok: stopped, ...next, cleanup: { errors: stopped ? [] : [reason] } };
}
