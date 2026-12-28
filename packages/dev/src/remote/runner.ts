import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Machine, PortForward, ServiceStatus } from "@runfn/core";
import { loadDevFnPolicy, loadTrustedDevFnConfig } from "../config/index.js";
import { isProjectDigestTrusted } from "../config/trust.js";
import { resolveInstanceIdentity } from "../core/identity.js";
import { resolveAllocationUrls, selectedProxyRoutes } from "../core/orchestrator.js";
import { readStableRemoteReceipt, writeReceipt } from "../core/runtime.js";
import { DevFnError, type LifecycleReceipt } from "../core/types.js";
import { FilePortRegistry, readLocalNameClaims, withRoutingLock } from "../ports/index.js";
import { processBirthSignature } from "../processes/index.js";
import { resolveHttpReadinessUrl } from "../processes/readiness.js";
import { CaddyProxyController, ProxyError, resolveProxySettings } from "../proxy/index.js";
import { remoteProvider } from "./command.js";
import { createFreshnessGate, type FreshnessFailure } from "./freshness.js";
import { readRegisteredMachine } from "./machines.js";
import { frozenInstall, remoteProfile, REMOTE_HEARTBEAT_TIMEOUT_MS } from "./profile.js";
import { releaseMachineClaim, writeRemoteInput } from "./receipt.js";
import { readRemoteSource } from "./source.js";
import { createRemoteSourceSync, type RemoteSourceAcknowledgement, type RemoteSourceSyncState, type RemoteSourceWatch } from "./sync.js";

const [root, manifest, stateDir, instanceId, runtime, invocation] = process.argv.slice(2);

function watcher(root: string, excluded: string): RemoteSourceWatch {
  return (notify) => {
    const active = watch(root, { recursive: true }, (_kind, item) => {
      if (!item) return notify("overflow");
      const first = item.split(path.sep)[0];
      if (first !== ".git" && first !== ".devfn" && first !== excluded && first !== "node_modules") notify("change");
    });
    active.on("error", () => notify("unhealthy"));
    return () => active.close();
  };
}

async function json<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function waitService(machine: Machine, generation: number, signal: AbortSignal): Promise<ServiceStatus> {
  const guard = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  for (;;) {
    guard.throwIfAborted();
    const status = await machine.service!.status();
    if (status.generation === generation && status.state === "running") return status;
    if (status.generation === generation && status.state === "failed") throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The remote app failed to start.");
    await sleep(100, undefined, { signal: guard });
  }
}

async function health(port: number, pathname: string, expected: number | undefined, signal: AbortSignal, timeoutMs = REMOTE_HEARTBEAT_TIMEOUT_MS) {
  const url = resolveHttpReadinessUrl({ type: "http", port: "forward", path: pathname }, { forward: port });
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) });
  await response.body?.cancel();
  if (expected === undefined ? response.status >= 500 : response.status !== expected) throw new Error("Remote preview is not ready.");
}

async function run() {
  if (!root || !manifest || !stateDir || !instanceId || !runtime || !invocation) return;
  const saved = await readStableRemoteReceipt(root, runtime);
  if (!saved?.remote || saved.instanceId !== instanceId || saved.invocationId !== invocation) return;
  const receipt = saved;
  const remote = saved.remote;
  if (remote.controller?.pid !== process.pid) return;
  const processIdentity = await processBirthSignature(process.pid);
  if (!processIdentity || processIdentity !== remote.controller.birthSignature) return;
  const shutdown = new AbortController();
  const { signal } = shutdown;
  for (const stop of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(stop, () => shutdown.abort());
  let journal = Promise.resolve();
  const persist = (state: LifecycleReceipt["state"], reason?: string) => {
    receipt.state = state;
    remote.reason = reason;
    receipt.updatedAt = new Date().toISOString();
    const next = structuredClone(receipt);
    const written = journal.then(() => writeReceipt(next));
    journal = written.catch(() => undefined);
    return written;
  };
  await persist("starting");
  const registered = await readRegisteredMachine(stateDir, remote.machine);
  if (!registered || registered.revision !== remote.registration) {
    await persist("failed", "The remote machine registration changed.");
    return;
  }
  const loaded = await loadTrustedDevFnConfig({ cwd: root, configPath: manifest, stateDir });
  const identity = await resolveInstanceIdentity(loaded.config.project.id, root, runtime);
  let profile = await remoteProfile(loaded.config, root, manifest, receipt.profile, receipt.localNames ?? {}, identity);
  await readRemoteSource(root, { runtimeDir: loaded.config.runtimeDir, signal });
  const proxy = new CaddyProxyController(stateDir);
  const gate = await createFreshnessGate();
  gate.setState({ state: "disconnected" });
  let sdk: Awaited<ReturnType<typeof remoteProvider>> | undefined;
  let machine: Machine | undefined;
  let port = 0;
  let forward: PortForward | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let activeProbe = false;
  let ownsRoutes = false;
  let registeredController = false;
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  let ready = false;
  let refreshDone = remote.lastRefreshId === invocation;
  let sourceSync: ReturnType<typeof createRemoteSourceSync> | undefined;
  const syncFile = path.join(receipt.runtimeDir, "remote-source.json");
  const refreshFile = path.join(receipt.runtimeDir, "remote-refresh.json");
  const settingsFile = path.join(receipt.runtimeDir, "remote-settings.json");
  const invalidate = (state: FreshnessFailure) => {
    ready = false;
    gate.setState({ state });
    const previous = forward;
    forward = undefined;
    void previous?.close().catch(() => {});
  };
  const ensureMachine = async () => {
    sdk ??= await remoteProvider(registered);
    if (!machine) {
      if (!remote.ref && !remote.createRequested) {
        remote.createRequested = true;
        await persist("starting");
      }
      machine = remote.ref ? await sdk.run.machines.attach(remote.ref) : await sdk.run.machines.create({
        provider: "ssh", lifetime: "persistent", maxLifeMs: registered.maxLifeMs, operationId: remote.operationId,
        metadata: { devrollInstance: instanceId, devrollInvocation: remote.operationId }, signal,
      });
      remote.ref = { provider: machine.provider, id: machine.id };
      remote.expiresAt = machine.expiresAt;
      port = Number(machine.metadata?.runfnPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !machine.workspace || !machine.ports || !machine.service || !machine.extend) {
        throw new Error("The registered machine lacks the required service capabilities.");
      }
      await persist("starting");
    }
    return machine;
  };
  try {
    const suffix = (await loadDevFnPolicy(root, loaded.config.policy))?.policy.hostnameSuffix ?? ".localhost";
    const routes = await selectedProxyRoutes(profile.config, profile.plan, identity, root,
      { [profile.portName]: gate.port }, suffix, stateDir);
    await withRoutingLock(stateDir, async () => {
      const { claims } = await readLocalNameClaims(stateDir);
      for (const claim of claims) {
        if (claim.instanceId === instanceId || !routes.some((item) => item.hostname === claim.hostname) ||
          !await registry.instanceMayRun(claim.instanceId)) continue;
        throw new DevFnError("DEVFN_RUNTIME_INVALID", `${claim.hostname} is held by ${claim.holder}. Run devroll down there or choose another --name.`);
      }
      await proxy.assertRouteOwnershipAvailable(routes, instanceId);
      await registry.reserve({
        projectId: receipt.projectId, instanceId, invocationId: invocation, profile: receipt.profile,
        requests: [], initialState: "ready", owners: [{ node: profile.processName, process: {
          pid: process.pid, birthSignature: processIdentity, recordedAt: remote.controller!.startedAt,
        } }],
      });
      registeredController = true;
      receipt.routes = await proxy.upsert(routes.map((route) => ({ ...route,
        remotePreview: true,
        serviceProcess: { pid: process.pid, birthSignature: processIdentity } })), instanceId);
    }, { signal });
    ownsRoutes = true;
    receipt.allocations = [{
      id: `${instanceId}:${profile.portName}`, projectId: receipt.projectId, instanceId, service: profile.portName,
      protocol: "tcp", host: gate.host, port: gate.port, invocationId: invocation, state: "active", source: "ephemeral",
      createdAt: receipt.startedAt, updatedAt: receipt.updatedAt,
    }];
    receipt.urls = resolveAllocationUrls(receipt.allocations, receipt.routes, new Set([profile.portName]), {}, await resolveProxySettings(stateDir));
    await persist("starting");
    const wasAttached = !!remote.ref;
    await ensureMachine();
    async function refreshDeadline() {
      const target = await ensureMachine();
      const request = await json<{ operationId: string }>(refreshFile);
      const refreshId = request?.operationId && request.operationId !== remote.lastRefreshId ? request.operationId
        : !refreshDone ? invocation : undefined;
      if (!refreshId) return;
      if (wasAttached || refreshId !== invocation) {
        remote.expiresAt = await target.extend!({ operationId: refreshId, maxLifeMs: registered!.maxLifeMs });
      }
      remote.lastRefreshId = refreshId;
      refreshDone = true;
    }
    async function synchronize(ack: RemoteSourceAcknowledgement, verified: AbortSignal) {
      const target = await ensureMachine();
      await refreshDeadline();
      const state = await json<RemoteSourceSyncState>(syncFile);
      const install = await frozenInstall(root);
      const relevant = state?.acknowledged.entries.filter(({ path: file }) => file === install.lock || profile.restartOn.has(file)) ?? [];
      const revision = createHash("sha256").update(JSON.stringify(relevant.map(({ path: file, digest }) => [file, digest]).sort())).digest("hex");
      const applied = await json<{ revision: string; pending?: true }>(settingsFile);
      const currentForward = forward;
      const checkCurrentForward = currentForward && applied?.revision === revision && !applied.pending;
      const [observed] = await Promise.all([
        target.service!.status(),
        checkCurrentForward && health(currentForward.port, profile.readinessPath, profile.readinessStatus, verified),
      ]);
      let status = observed;
      if (applied?.revision !== revision || applied?.pending || status.state === "idle" || status.state === "failed") {
        const installChanged = !applied || applied.revision !== revision &&
          ack.changedPaths.some((file) => file === install.lock || file === "package.json");
        invalidate(installChanged ? "installing" : "restarting");
        await persist("starting", installChanged ? "Installing dependencies." : "Restarting the remote preview.");
        if (installChanged) {
          const result = await target.exec(install.argv, { timeoutMs: 120_000, signal });
          if (result.exitCode !== 0) throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The frozen dependency install failed.");
        }
        await writeRemoteInput(settingsFile, { revision, pending: true });
        const generation = Math.max(remote.generation, status.generation ?? 0) + 1;
        await target.service!.apply({ operationId: `devroll-${invocation}-${generation}`, generation, ...profile.build(port) });
        status = await waitService(target, generation, signal);
        await writeRemoteInput(settingsFile, { revision });
        remote.generation = generation;
      } else if (status.state === "starting" && status.generation) {
        status = await waitService(target, status.generation, signal);
      }
      if (status.bootId !== ack.bootId || !status.launchId || status.state !== "running") {
        throw new Error("The checked source and running service no longer match.");
      }
      if (forward && remote.launchId !== status.launchId) invalidate("restarting");
      if (!forward) {
        const active = await target.ports!.forward({ port, signal });
        void active.closed.then(() => {
          if (forward !== active || signal.aborted) return;
          invalidate("disconnected");
          void persist("degraded", "The remote preview connection was lost.").catch(() => {});
          sourceSync?.notify("wake");
        });
        forward = active;
      }
      const active = forward;
      if (!checkCurrentForward || active !== currentForward) {
        await health(active.port, profile.readinessPath, profile.readinessStatus, verified, profile.startupReadinessTimeoutMs);
      }
      verified.throwIfAborted();
      if (forward !== active) throw new Error("The private forward closed during verification.");
      gate.setTarget({ port: active.port, generation: ack.generation });
      if (!gate.setState({ state: "ready", expiresAt: remote.expiresAt })) {
        throw new Error("The verified remote lease expired before readiness could be published.");
      }
      ready = true;
      remote.bootId = ack.bootId;
      remote.notFound = undefined;
      remote.sourceDigest = ack.digest;
      remote.launchId = status.launchId;
      await persist("ready");
    }
    let validatedProfile = profile;
    let profileDigest: string | undefined;
    sourceSync = createRemoteSourceSync({
      workspace: {
        async apply(request) { return (await ensureMachine()).workspace!.apply(request); },
        async status() { return (await ensureMachine()).workspace!.status(); },
      },
      readSource: (signal) => readRemoteSource(root, { runtimeDir: loaded.config.runtimeDir, signal }),
      loadState: () => json(syncFile),
      saveState: (state) => writeRemoteInput(syncFile, state),
      async validateApply(entries) {
        const digest = entries.find((entry) => entry.path === profile.manifest)?.digest;
        if (!digest || !await isProjectDigestTrusted(root, manifest, digest, stateDir)) {
          throw new DevFnError("DEVFN_MANIFEST_UNTRUSTED", "The remote source is missing its trusted manifest.");
        }
        if (digest === profileDigest) return;
        const trusted = await loadTrustedDevFnConfig({ cwd: root, configPath: manifest, stateDir, signal, expectedDigest: digest });
        const updated = await remoteProfile(trusted.config, root, manifest, receipt.profile, receipt.localNames ?? {}, identity);
        const changedRoutes = await selectedProxyRoutes(updated.config, updated.plan, identity, root,
          { [updated.portName]: gate.port }, suffix, stateDir);
        if (trusted.config.project.id !== receipt.projectId || trusted.config.runtimeDir !== loaded.config.runtimeDir ||
          updated.portName !== profile.portName || updated.processName !== profile.processName || JSON.stringify(changedRoutes) !== JSON.stringify(routes)) {
          throw new Error("The manifest changed runtime identity or routing. Run devroll down before starting it again.");
        }
        validatedProfile = updated;
        profileDigest = digest;
      },
      onApplying({ changedPaths, recovering }) {
        if (changedPaths.includes(profile.manifest) && remote.sourceDigest) invalidate("restarting");
        profile = validatedProfile;
        if (recovering) invalidate("copy-failed");
        else if (ready) gate.setState({ state: changedPaths.length > 1 ? "committing" : "pending" });
      },
      onVerified: synchronize,
      onError(error) {
        if (signal.aborted) return;
        const errorCode = (error as { code?: string })?.code;
        const expired = remote.expiresAt !== undefined && remote.expiresAt <= Date.now();
        invalidate(expired ? "expired" : errorCode === "TRANSFER_FAILED" ? "copy-failed" : "disconnected");
        if (errorCode === "NOT_FOUND" || errorCode === "MACHINE_LOST") {
          if (errorCode === "NOT_FOUND") remote.notFound = true;
          machine = undefined;
          void persist("degraded", `Preview unavailable. Run devroll up --on ${remote.machine} to recover.`).catch(() => {});
        } else {
          const reason = errorCode === "DEVFN_MANIFEST_UNTRUSTED" || (error instanceof Error && /manifest is not trusted/i.test(error.message))
            ? `Review the changed manifest and run devroll up --on ${remote.machine} --trust.`
            : expired ? `Preview expired. Run devroll up --on ${remote.machine}.`
            : error instanceof DevFnError || (error instanceof Error && error.message.startsWith("The manifest changed runtime identity")) ? error.message
            : "The remote preview has not verified its latest state.";
          void persist("degraded", reason).catch(() => {});
        }
      },
      onInvalidated(event) {
        if (event === "change") gate.setState({ state: "pending" });
        else invalidate("disconnected");
      },
      watch: watcher(root, (loaded.config.runtimeDir ?? ".devfn").split(path.sep)[0]!),
    });
    sourceSync.start();
    heartbeat = setInterval(() => {
      if (!ready || !forward || activeProbe || signal.aborted) return;
      const active = forward;
      activeProbe = true;
      void health(active.port, profile.readinessPath, profile.readinessStatus, signal).catch(() => {
        if (forward === active && !signal.aborted) {
          invalidate("disconnected");
          void persist("degraded", "The remote preview connection was lost.").catch(() => {});
          sourceSync?.notify("wake");
        }
      }).finally(() => { activeProbe = false; });
    }, 2_000);
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    // First of all: whoever stops this process may not wait for the cleanup.
    await persist("degraded", "The local helper of this preview was stopped.");
  } catch (error) {
    invalidate("disconnected");
    if (!signal.aborted) {
      if (!remote.ref && !machine) {
        // Leave the operation and local marker if start may have reached the host.
        remote.cleanupPending = remote.createRequested;
        if (!remote.cleanupPending) await releaseMachineClaim(stateDir, receipt).catch(() => {});
      }
      await persist("failed", error instanceof DevFnError ? error.message :
        error instanceof ProxyError && error.code === "DEVFN_PROXY_OWNERSHIP_CONFLICT" ? `${error.message} Choose another --name or stop its owner.` :
        "The remote preview could not start. Check the machine registration and view the runtime status.");
    }
  } finally {
    clearInterval(heartbeat);
    await sourceSync?.close();
    await forward?.close().catch(() => {});
    await gate.close();
    await journal;
    // A stopped helper leaves its route, which then says so. Only devroll down removes it.
    if (ownsRoutes && !signal.aborted) await proxy.removeInstance(instanceId).catch(() => {});
    if (registeredController) await registry.release({ invocationId: invocation }).catch(() => {});
    await sdk?.close();
  }
}

async function launchAuthorized(): Promise<boolean> {
  if (!process.connected) return false;
  return new Promise((resolve) => {
    process.once("disconnect", () => resolve(false));
    process.once("message", (message) => resolve(message === invocation));
  });
}

try {
  if (await launchAuthorized()) await run();
} catch {
  if (root && instanceId && runtime && invocation) {
    const receipt = await readStableRemoteReceipt(root, runtime).catch(() => null);
    if (receipt?.remote && receipt.instanceId === instanceId && receipt.invocationId === invocation) {
      receipt.state = "failed";
      receipt.remote.reason = "The remote controller could not load the trusted project or its local state.";
      receipt.updatedAt = new Date().toISOString();
      await writeReceipt(receipt).catch(() => {});
    }
  }
  process.exitCode = 1;
}
