import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveInstanceIdentity, selectRuntime } from "../core/identity.js";
import { claimLocalNamesLocked, selectedProxyRoutes } from "../core/orchestrator.js";
import { matchesRemoteManifest, readReceipt, readStableRemoteReceipt, secureRuntimeDirectory, writeReceipt } from "../core/runtime.js";
import { DevFnError, type LifecycleReceipt } from "../core/types.js";
import type { RouteHealthReport } from "../core/route-health.js";
import { processBirthSignature, processIdentityStatus, stopProcessGroup } from "../processes/index.js";
import type { DevFnConfig } from "../config/index.js";
import { hostProgram, searchPathValue } from "../config/host-programs.js";
import { readRegisteredMachine, withMachineRegistryLock, type RegisteredMachine } from "./machines.js";
import { remoteProfile } from "./profile.js";
import { readRecoveryClaim, recordMachineClaim, releaseClaim, releaseMachineClaim, withMachineClaimLock, withRemoteLock, writeRemoteInput } from "./receipt.js";
import { FilePortRegistry, withRoutingLock } from "../ports/index.js";
import { REMOTE_LEGACY_TARGET_PORT } from "../ports/proxy-state.js";
import { CaddyProxyController, ProxyError } from "../proxy/index.js";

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
  explicitTimeout?: boolean;
};

export async function remoteProvider(machine: RegisteredMachine) {
  try {
    const [{ runfn }, { ssh }] = await Promise.all([import("@runfn/core"), import("@runfn/ssh")]);
    const sshEnv = { PATH: (searchPathValue(process.env) ?? "").split(path.delimiter)
      .filter((folder) => !/[%$\r\n]/.test(folder) && (process.platform !== "win32" || path.parse(folder).root.length > 1))
      .join(path.delimiter) };
    const [sshProgram, keyscan] = await Promise.all([hostProgram("ssh", sshEnv), hostProgram("ssh-keyscan", sshEnv)]).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "Install the OpenSSH client (ssh and ssh-keyscan) outside this project. Run devroll up locally.");
    });
    const adapter = await ssh({ ...machine, name: "ssh", mode: "folder", isolation: "none",
      sshPath: sshProgram.file, sshKeyscanPath: keyscan.file, searchPath: sshProgram.env.PATH,
    });
    const run = runfn({ providers: [adapter] });
    const caps = run.capabilities("ssh");
    if (![caps.persistent, caps.privateForward, caps.supervisedService, caps.workspaceApply, caps.exec].every(Boolean)) {
      await adapter.close();
      throw new DevFnError("DEVFN_REMOTE_UNSUPPORTED", `${machine.name} cannot supervise a private preview. Run devroll up locally.`);
    }
    return {
      run, close: () => adapter.close(),
      stopByOperation: (operationId: string, options?: { keepFiles?: boolean }) => adapter.stopByOperation(operationId, options),
    };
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

async function controllerStatus(receipt: LifecycleReceipt) {
  const identity = receipt.remote?.controller;
  return identity && await processIdentityStatus(identity.pid, identity.birthSignature, identity.startedAt);
}

async function controllerLive(receipt: LifecycleReceipt) {
  return await controllerStatus(receipt) === "running";
}

/** Only NOT_FOUND from the allocation lookup confirms the machine is absent. */
export async function attachRecordedMachine<T>(attach: () => Promise<T>): Promise<T | undefined> {
  try { return await attach(); }
  catch (error) {
    if ((error as { code?: string })?.code !== "NOT_FOUND") throw error;
  }
}

/** Check both in-progress name reservations and the routes already published by Caddy under the routing lock. */
export async function assertRemoteRouteOwnership(
  proxy: CaddyProxyController, registry: FilePortRegistry, stateDir: string,
  routes: Awaited<ReturnType<typeof selectedProxyRoutes>>, instanceId: string, invocationId: string,
) {
  try {
    const commitClaims = await claimLocalNamesLocked(registry, stateDir, routes, instanceId, invocationId);
    await proxy.assertRouteOwnershipAvailable(routes, instanceId);
    return commitClaims;
  } catch (error) {
    if (error instanceof ProxyError && error.code === "DEVFN_PROXY_OWNERSHIP_CONFLICT" ||
        error instanceof DevFnError && error.code === "DEVFN_LOCAL_NAME_HELD") {
      const message = error.message.replace(/, or start this one with another --name\.$/, ".");
      throw new DevFnError("DEVFN_LOCAL_NAME_HELD", `${message} To change this remote preview's address, set remote.name in the profile.`);
    }
    throw error;
  }
}

export async function startRemote(options: StartOptions) {
  const { config, cwd, stateDir, runtime, machine, profile } = options;
  const startupLimit = options.explicitTimeout ? undefined : AbortSignal.timeout(180_000);
  const signal = startupLimit && options.signal ? AbortSignal.any([startupLimit, options.signal]) : startupLimit ?? options.signal;
  const identity = await resolveInstanceIdentity(config.project.id, cwd, runtime);
  const instanceId = identity.instanceId;
  const root = await realpath(cwd);
  const requestedManifest = path.resolve(root, path.relative(cwd, options.manifest));
  const stateRoot = await realpath(stateDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return path.resolve(stateDir);
  });
  const relativeState = path.relative(root, stateRoot);
  if (!relativeState || (!path.isAbsolute(relativeState) && relativeState !== ".." && !relativeState.startsWith(`..${path.sep}`))) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Move the Devroll state directory outside the remote checkout.");
  }
  const start = async () => {
    signal?.throwIfAborted();
    const active = await readStableRemoteReceipt(root, selectRuntime(runtime));
    if (active && active.instanceId !== instanceId) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime has an active remote preview under its previous project ID. Run devroll down before starting it again.");
    }
    let previous = await readReceipt(config, root, instanceId, selectRuntime(runtime));
    const recordedNames = previous?.remote ? previous.localNames : undefined;
    const recordedProfile = previous?.profile;
    if (previous?.state === "stopped") {
      signal?.throwIfAborted();
      if (previous.remote) await clearPreviousRemote(previous);
      previous = null;
    }
    if (previous && !previous.remote) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime is already local. Run devroll down before selecting a machine.");
    }
    if (previous?.remote && !await matchesRemoteManifest(previous.remote.manifest, requestedManifest)) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This remote runtime belongs to another manifest. Select that manifest or use a different runtime.");
    }
    if (previous?.remote && (previous.remote.machine !== machine || previous.remote.cleanupPending)) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime holds a different machine or has pending cleanup. Run devroll down first.");
    }
    const registered = await readRegisteredMachine(stateDir, machine);
    if (!registered) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown machine ${machine}. Run devroll dev machine list.`);
    if (previous?.remote && previous.remote.registration !== registered.revision) {
      if (previous.state !== "failed" || previous.remote.ref || previous.remote.createRequested || await controllerLive(previous)) {
        throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime's machine registration changed. Restore it before recovering or stopping the runtime.");
      }
      signal?.throwIfAborted();
      await clearPreviousRemote(previous);
      previous = null;
    }
    let restart = false;
    if (previous?.remote?.ref && (previous.remote.notFound ||
      previous.remote.expiresAt !== undefined && previous.remote.expiresAt <= Date.now())) {
      signal?.throwIfAborted();
      const ref = previous.remote.ref;
      const { run, close } = await remoteProvider(registered);
      try {
        const confirmed = await attachRecordedMachine(() => run.machines.attach(ref));
        restart = !confirmed || confirmed.expiresAt !== undefined && confirmed.expiresAt <= Date.now();
      } finally { await close(); }
    }
    signal?.throwIfAborted();
    const existing = restart ? null : previous;
    if (existing && profile !== undefined && profile !== existing.profile) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "This runtime holds a different machine or has pending cleanup. Run devroll down first.");
    }
    const manifest = existing?.remote?.manifest ?? await realpath(requestedManifest);
    const selectedProfile = profile ?? existing?.profile ?? config.defaultProfile ?? "default";
    const names = !Object.keys(options.localNames).length && recordedProfile === selectedProfile
      ? recordedNames ?? {} : options.localNames;
    const preview = await remoteProfile(config, root, manifest, selectedProfile, names, identity);
    const authorization = randomUUID();
    const routes = await selectedProxyRoutes(preview.config, preview.plan, identity, root, { [preview.portName]: 49152 }, ".localhost", stateDir);
    const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: options.env });
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const liveController = existing && await controllerLive(existing);
    const canRefresh = !existing?.routes.some((route) => route.remotePreview &&
      (!route.remoteSocket || route.targetPort !== REMOTE_LEGACY_TARGET_PORT));
    await withRoutingLock(stateDir, async () => {
      await assertRemoteRouteOwnership(proxy, registry, stateDir, routes, instanceId, authorization);
      await proxy.assertActivationReady(routes, instanceId, signal, { reuseProxySettings: !!liveController && canRefresh });
    }, { signal });
    if (restart && previous) {
      signal?.throwIfAborted();
      const ended = await stopRemoteLocked(previous, stateDir);
      if (!ended.ok) throw new DevFnError("DEVFN_REMOTE_STOP_UNCONFIRMED", ended.cleanup.errors[0]!);
      await clearPreviousRemote(previous);
      previous = null;
    }
    if (previous?.remote && (JSON.stringify(previous.localNames ?? {}) !== JSON.stringify(preview.names) ||
        previous.routes.some((route) => route.hostname.toLowerCase() !== preview.hostname))) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "A live remote runtime already owns a local address. Run devroll down before renaming it.");
    }
    const { readRemoteSource } = await import("./source.js");
    await readRemoteSource(root, { runtimeDir: config.runtimeDir, stateDir, signal, incremental: !!previous?.remote?.ref });
    signal?.throwIfAborted();
    const currentController = previous && await controllerStatus(previous);
    signal?.throwIfAborted();
    if (currentController === "unverified") {
      throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "Could not verify the existing remote preview helper. Retry devroll up, or run devroll down to stop the preview first.");
    }
    if (previous?.remote && currentController === "running") {
      if (canRefresh) {
        await writeRemoteInput(path.join(previous.runtimeDir, "remote-refresh.json"), { operationId: authorization });
        return waitForRemote(config, previous, authorization, proxy, signal);
      }
      await stopProcessGroup(previous.remote.controller!, "legacy remote preview controller", 5000);
      previous = await readStableRemoteReceipt(root, selectRuntime(runtime)) ?? previous;
      signal?.throwIfAborted();
    }
    const obsoleteInvocation = previous?.invocationId;
    const oldController = previous?.remote?.controller;
    if (obsoleteInvocation && oldController && await processIdentityStatus(oldController.pid, oldController.birthSignature, oldController.startedAt) === "exited") {
      await withRoutingLock(stateDir, () => registry.release({ instanceId, invocationId: obsoleteInvocation }), { signal });
    }
    const runtimeDir = await secureRuntimeDirectory(config, root, instanceId);
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    if (!previous) await clearRemoteFiles(runtimeDir);
    else await removeRemoteFile(runtimeDir, "remote-refresh.json");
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
      signal?.throwIfAborted();
      await writeReceipt(receipt);
      await recordMachineClaim(stateDir, receipt, config.project.name);
    }, signal);
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./runner.js", import.meta.url)), root, manifest, stateDir, instanceId,
      selectRuntime(runtime), authorization,
    ], {
      cwd: root, env: options.env, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
      const pid = child.pid!;
      const birthSignature = await processBirthSignature(pid);
      if (!birthSignature || child.exitCode !== null || !child.connected) {
        throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "Could not verify the local helper before startup.");
      }
      receipt.remote!.controller = { pid, birthSignature, startedAt: now };
      await writeReceipt(receipt);
      await recordMachineClaim(stateDir, receipt, config.project.name);
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => child.send(authorization, (error) => error ? reject(error) : resolve()));
      child.disconnect();
      child.unref();
      return await waitForRemote(config, receipt, authorization, proxy, signal);
    } catch (error) {
      if (child.connected) child.disconnect();
      if (signal?.aborted && !previous) {
        const current = await readStableRemoteReceipt(root, selectRuntime(runtime));
        if (current?.invocationId === authorization) await stopRemoteLocked(current, stateDir);
      }
      throw error;
    }
  };
  try {
    return await withRemoteLock(root, `remote-${selectRuntime(runtime)}`, () =>
      withRemoteLock(root, instanceId, () => withMachineClaimLock(stateDir, instanceId, start, signal), signal), signal);
  } catch (error) {
    if (startupLimit?.aborted && !options.signal?.aborted) {
      throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The remote preview did not confirm readiness within 180 seconds. Check devroll ps.");
    }
    throw error;
  }
}

async function waitForRemote(config: DevFnConfig, receipt: LifecycleReceipt, authorization: string, proxy: CaddyProxyController, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    const current = await readReceipt(config, receipt.root, receipt.instanceId, receipt.runtime);
    if (current?.remote?.lastRefreshId === authorization && current.state === "ready") {
      const route = current.routes[0];
      if (route?.remoteSocket) {
        const routed = await proxy.remoteRouteUsesSocket(route).catch(() => undefined);
        signal?.throwIfAborted();
        if (routed === true) return { ok: true, ...current, routes: routeReports(current) };
        if (routed === false) await proxy.repairRemoteRoute(route, signal);
        else await proxy.restartIfStopped({ proceed: async () => !signal?.aborted, signal });
      }
    }
    if (current?.state === "failed" &&
        (current.invocationId === authorization || current.remote?.lastRefreshId === authorization)) {
      return { ok: false, ...current };
    }
    await sleep(100, undefined, { signal });
  }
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
  const route = receipt.routes[0];
  const routed = live && receipt.state === "ready" && route?.remoteSocket && receipt.stateDir
    ? await new CaddyProxyController(receipt.stateDir).remoteRouteUsesSocket(route).catch(() => undefined) : true;
  const state = (live && routed === true) || receipt.state === "failed" ? receipt.state : "degraded";
  const reason = routed === false ? "The local proxy is reconnecting this preview."
    : routed === undefined ? `The local proxy is unavailable. Run devroll up --on ${remote.machine}.`
    : expired ? `Preview expired. Run devroll up --on ${remote.machine}.`
    : !live && state !== "failed" && !remote.cleanupPending ? `Preview paused. Run devroll up --on ${remote.machine} to reconnect.` : remote.reason;
  if (!live && receipt.state === "ready" && reason) await recordEndedController(receipt, reason);
  return { ...receipt, state, ok: state === "ready", remote: { ...remote, reason }, routes: routeReports(receipt, state, reason),
    ...(remote.process && { processes: [{ name: remote.process, state: state === "ready" || routed !== true ? "running" : state }] }) };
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
    const chunks = [];
    if (tail) {
      for await (const line of machine.service?.logs({ signal: AbortSignal.timeout(20_000) }) ?? []) chunks.push(line.text);
    }
    return { ok: true, runtime: receipt.runtime ?? null, logs: { [selected]: tailRemoteLogs(chunks, tail) } };
  } finally { await close(); }
}

export function tailRemoteLogs(chunks: readonly string[], tail: number): string {
  if (!tail) return "";
  const text = chunks.join("");
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return lines.slice(-tail).join("");
}

async function removeRemoteFile(runtimeDir: string, name: string) {
  await unlink(path.join(runtimeDir, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function clearRemoteFiles(runtimeDir: string) {
  for (const name of ["remote-source.json", "remote-settings.json", "remote-refresh.json"]) {
    await removeRemoteFile(runtimeDir, name);
  }
}

async function clearPreviousRemote(receipt: LifecycleReceipt) {
  await clearRemoteFiles(receipt.runtimeDir);
  if (receipt.stateDir) await releaseMachineClaim(receipt.stateDir, receipt);
}

export async function stopRemote(receipt: LifecycleReceipt, stateDir: string) {
  const { instanceId, root, remote } = receipt;
  return withRemoteLock(root, instanceId, () => withMachineClaimLock(stateDir, instanceId, async () => {
    const current = await readStableRemoteReceipt(root, selectRuntime(receipt.runtime));
    if (!current?.remote) return { ok: true, alreadyStopped: true, state: "stopped", runtime: selectRuntime(receipt.runtime) };
    if (current.remote.operationId !== remote?.operationId) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "The remote runtime changed. Run devroll down again.");
    }
    return stopRemoteLocked(current, stateDir);
  }));
}

async function requireMissingCheckout(root: string) {
  const parent = path.dirname(root);
  const entries = await (async () => {
    if (await realpath(parent) !== parent) throw new Error("Parent path changed");
    return readdir(parent);
  })().catch(() => {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Could not read the recorded checkout's parent folder. Reconnect its drive or check the original path.");
  });
  const present = entries.includes(path.basename(root)) || await lstat(root).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (present) throw new DevFnError("DEVFN_RUNTIME_INVALID", "The recorded checkout still exists. Run devroll down there.");
}

export async function recoverRemote(stateDir: string, instanceId: string, announce: (text: string) => void) {
  return withMachineClaimLock(stateDir, instanceId, async () => {
    const { machine, reservation, ownership } = await readRecoveryClaim(stateDir, instanceId);
    const { root, projectName, registration, controller, invocationId } = ownership;
    await requireMissingCheckout(root);
    const registered = await readRegisteredMachine(stateDir, machine);
    if (registered?.revision !== registration) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "The recorded machine registration could not be verified. Check the original machine registration.");
    }
    announce(`Stopping preview for project ${JSON.stringify(projectName)} on ${JSON.stringify(machine)} from ${JSON.stringify(root)}.`);
    if (controller) await stopProcessGroup(controller, "orphaned remote preview controller", 5_000);
    let keptPath: string | undefined;
    try {
      const { stopByOperation, close } = await remoteProvider(registered);
      try { keptPath = await stopByOperation(reservation, { keepFiles: true }); }
      finally { await close(); }
      if (keptPath) announce(`Retained files on ${machine} at ${keptPath}. To remove them, run on ${machine}: rm -r -- '${keptPath}'`);
      // A restored checkout may already run locally under this instance.
      await new CaddyProxyController(stateDir).removeInstance(instanceId, { remoteOnly: true });
      if (invocationId) await releaseRemotePorts(stateDir, instanceId, invocationId);
    } catch {
      throw new DevFnError("DEVFN_REMOTE_STOP_UNCONFIRMED", `Cleanup unconfirmed. Retry devroll dev machine recover ${instanceId}.`);
    }
    await releaseClaim(stateDir, instanceId, reservation);
    return { ok: true, instanceId, machine, projectName, root, ...(keptPath && { keptPath }) };
  });
}

async function releaseRemotePorts(stateDir: string, instanceId: string, invocationId: string) {
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  await withRoutingLock(stateDir, () => registry.release({ instanceId, invocationId }));
}

async function stopRemoteLocked(current: LifecycleReceipt, stateDir: string) {
  const { instanceId } = current;
  const initial = current.remote!;
  let controllerPending = false;
  if (initial.controller) {
    const { pid, birthSignature, startedAt } = initial.controller;
    try { await stopProcessGroup(initial.controller, "remote preview controller", 5000); }
    catch (error) {
      if (await processIdentityStatus(pid, birthSignature, startedAt) !== "exited") throw error;
      controllerPending = true;
    }
    const latest = await readStableRemoteReceipt(current.root, selectRuntime(current.runtime));
    if (!latest?.remote || latest.remote.operationId !== initial.operationId) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "The remote runtime changed while stopping its helper. Retry devroll down.");
    }
    current = latest;
  }
  const target = current.remote!;
  const proxy = new CaddyProxyController(stateDir);
  const routeRemoved = target.routeRemoved === true || await proxy.removeInstance(instanceId).then(() => true, () => false);
  const expiry = new Date(target.expiresAt ?? NaN);
  const deadline = Number.isNaN(expiry.getTime()) ? "unconfirmed" : expiry.toISOString();
  let stopped = target.machineStopped === true || (!target.createRequested && !target.ref);
  const registered = stopped ? undefined : await readRegisteredMachine(stateDir, target.machine);
  if (!stopped && registered && registered.revision === target.registration) {
    try {
      const { run, stopByOperation, close } = await remoteProvider(registered);
      try {
        if (target.ref) await run.machines.stop(target.ref);
        else await stopByOperation(target.operationId);
        stopped = true;
      } finally { await close(); }
    } catch { /* Preserve the reference for another verified stop attempt. */ }
  }
  const now = new Date().toISOString();
  const errors = [];
  if (controllerPending) errors.push("Local helper group cleanup is unconfirmed. Retry devroll down.");
  else await releaseRemotePorts(stateDir, instanceId, current.invocationId).catch(() => {
    errors.push("Could not release the local port lease. Retry devroll down.");
  });
  if (!stopped) errors.push(`Stop unconfirmed. Retry devroll down. Machine expiry: ${deadline}.`);
  if (!routeRemoved) errors.push("Could not remove the local route. Retry devroll down.");
  const next: LifecycleReceipt = {
    ...current, state: "degraded", updatedAt: now,
    ...(routeRemoved && { routes: [], urls: {} }),
    remote: { ...target, controller: controllerPending ? initial.controller : undefined, machineStopped: stopped ? true : undefined,
      routeRemoved: routeRemoved ? true : undefined, cleanupPending: true },
  };
  if (!errors.length) {
    await writeReceipt(next);
    try { await releaseMachineClaim(stateDir, next); }
    catch { errors.push("Could not release the machine claim. Retry devroll down."); }
  }
  const ok = errors.length === 0;
  next.state = ok ? "stopped" : "degraded";
  next.remote!.cleanupPending = ok ? undefined : true;
  next.remote!.reason = errors.join(" ") || undefined;
  next.error = ok ? undefined : { code: "DEVFN_REMOTE_STOP_UNCONFIRMED", message: errors.join(" ") };
  await writeReceipt(next);
  return { ok, ...next, cleanup: { errors } };
}
