import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Machine, PortForward } from "@runfn/core";
import { loadTrustedDevFnConfig } from "../config/index.js";
import { isProjectDigestTrusted } from "../config/trust.js";
import { resolveInstanceIdentity } from "../core/identity.js";
import { resolveAllocationUrls, selectedProxyRoutes } from "../core/orchestrator.js";
import { readStableRemoteReceipt, writeReceipt } from "../core/runtime.js";
import { DevFnError, type LifecycleReceipt } from "../core/types.js";
import { FilePortRegistry, withRoutingLock } from "../ports/index.js";
import { REMOTE_LEGACY_TARGET_PORT } from "../ports/proxy-state.js";
import { processBirthSignature } from "../processes/index.js";
import { resolveHttpReadinessUrl } from "../processes/readiness.js";
import { CaddyProxyController, ProxyError, ProxySettingsError, resolveProxySettings } from "../proxy/index.js";
import { assertRemoteRouteOwnership, attachRecordedMachine, remoteProvider } from "./command.js";
import { createFreshnessGate, type FreshnessFailure } from "./freshness.js";
import { readRegisteredMachine } from "./machines.js";
import { frozenInstall, remoteProfile } from "./profile.js";
import { releaseMachineClaim, writeRemoteInput } from "./receipt.js";
import { clearRemoteReplacedDirectories, probeRemoteService, reconcileRemoteService, type RemoteSettings } from "./service.js";
import { excludedRemoteReplayPaths, readRemoteSource, remoteWatchFilter } from "./source.js";
import { remoteSyncFailureState } from "./startup-error.js";
import { createRemoteSourceSync, type RemoteSourceAcknowledgement, type RemoteSourceSyncState } from "./sync.js";
import { watchRemoteSource } from "./watch.js";

const [root, manifest, stateDir, instanceId, runtime, invocation] = process.argv.slice(2);

async function json<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function remoteApplyState(changedPaths: readonly string[], manifest: string, published: boolean, recovering: boolean) {
  if (recovering) return "copy-failed";
  if (published && changedPaths.includes(manifest)) return "restarting";
  return "committing";
}

async function health(port: number, pathname: string, expected: number | undefined, signal: AbortSignal, timeoutMs: number) {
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
  const sourceOptions = { runtimeDir: loaded.config.runtimeDir, stateDir };
  await readRemoteSource(root, { ...sourceOptions, signal, incremental: !!remote.ref });
  const proxy = new CaddyProxyController(stateDir);
  let gate = await createFreshnessGate({ privateSocket: true });
  gate.setState({ state: "disconnected" });
  let sdk: Awaited<ReturnType<typeof remoteProvider>> | undefined;
  let machine: Machine | undefined;
  let port = 0;
  let forward: PortForward | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let activeProbe = false;
  let repairingRoute: Promise<void> | undefined;
  let ownsRoutes = false;
  let registeredController = false;
  let triedGatePort = false;
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"), async () => {
    signal.throwIfAborted();
    if (triedGatePort) {
      await gate.close();
      gate = await createFreshnessGate({ privateSocket: true });
    }
    triedGatePort = true;
    return gate.port;
  });
  let ready = false;
  let published = false;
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
    const provider = sdk ??= await remoteProvider(registered);
    if (!machine) {
      if (!remote.ref && !remote.createRequested) {
        remote.createRequested = true;
        await persist("starting");
      }
      const ref = remote.ref;
      machine = ref ? await attachRecordedMachine(() => provider.run.machines.attach(ref)) : await provider.run.machines.create({
        provider: "ssh", lifetime: "persistent", maxLifeMs: registered.maxLifeMs, operationId: remote.operationId,
        metadata: { devrollInstance: instanceId, devrollInvocation: remote.operationId }, signal,
      });
      remote.notFound = machine ? undefined : true;
      if (!machine) throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", `Preview unavailable. Run devroll up --on ${remote.machine} to recover.`);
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
    const routes = await selectedProxyRoutes(profile.config, profile.plan, identity, root,
      { [profile.portName]: REMOTE_LEGACY_TARGET_PORT }, ".localhost", stateDir);
    const remoteRoutes = () => routes.map((route) => ({ ...route,
      remotePreview: true as const,
      remoteSocket: gate.socketPath,
      serviceProcess: { pid: process.pid, birthSignature: processIdentity } }));
    await withRoutingLock(stateDir, async () => {
      const commitClaims = await assertRemoteRouteOwnership(proxy, registry, stateDir, routes, instanceId, invocation);
      await proxy.assertActivationReady(remoteRoutes(), instanceId, signal);
      const processOwner = { pid: process.pid, birthSignature: processIdentity, recordedAt: remote.controller!.startedAt };
      await registry.reserve({
        projectId: receipt.projectId, instanceId, invocationId: invocation, profile: receipt.profile,
        requests: [{ name: profile.portName, spec: { ephemeral: true } }],
        owners: [{ node: profile.processName, process: processOwner }],
      });
      registeredController = true;
      await registry.markActive(invocation, { [profile.portName]: { process: processOwner } });
      receipt.allocations = (await registry.read()).allocations.filter((allocation) => allocation.invocationId === invocation);
      await commitClaims();
      receipt.routes = await proxy.upsert(remoteRoutes(), instanceId);
    }, { signal });
    ownsRoutes = true;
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
      profile = validatedProfile;
      const state = await json<RemoteSourceSyncState>(syncFile);
      const install = await frozenInstall(root);
      const relevant = state?.acknowledged.entries.filter(({ path: file }) => file === install.lock || profile.restartOn.has(file)) ?? [];
      const revision = createHash("sha256").update(JSON.stringify(relevant.map(({ path: file, digest }) => [file, digest]).sort())).digest("hex");
      const settings = await json<RemoteSettings>(settingsFile);
      const service = target.service!;
      const status = await reconcileRemoteService({
        settings, revision, sourceDigest: ack.digest, current: await service.status(), generation: remote.generation, operationId: remote.operationId,
        installChanged: !settings || settings.revision !== revision && ack.changedPaths.some((file) => file === install.lock || file === "package.json"),
        installAuthorization: remote.lastRefreshId ?? invocation,
        spec: profile.build(port), apply: (input) => service.apply(input), status: () => service.status(),
        install: () => target.exec(install.argv, { timeoutMs: 120_000, signal }),
        async begin(installing) {
          invalidate(installing ? "installing" : "restarting");
          await persist("starting", installing ? "Installing dependencies." : "Restarting the remote preview.");
        },
        save: (next) => writeRemoteInput(settingsFile, next), signal,
      });
      if (status.bootId !== ack.bootId || !status.launchId || status.state !== "running") {
        throw new Error("The checked source and running service no longer match.");
      }
      if (forward && remote.launchId !== status.launchId) invalidate("restarting");
      const currentForward = forward;
      if (!currentForward) {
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
      if (!active) throw new Error("The private forward closed during verification.");
      if (active !== currentForward) {
        await health(active.port, profile.readinessPath, profile.readinessStatus, verified, profile.startupReadinessTimeoutMs);
      }
      verified.throwIfAborted();
      if (forward !== active) throw new Error("The private forward closed during verification.");
      gate.setTarget({ port: active.port, generation: ack.generation });
      if (!gate.setState({ state: "ready", expiresAt: remote.expiresAt })) {
        throw new Error("The verified remote lease expired before readiness could be published.");
      }
      ready = true;
      published = true;
      remote.bootId = ack.bootId;
      remote.generation = status.generation ?? remote.generation;
      remote.sourceDigest = ack.digest;
      remote.launchId = status.launchId;
      await persist("ready");
    }
    let validatedProfile = profile;
    let profileDigest: string | undefined;
    const affectsSource = await remoteWatchFilter(root, loaded.config.runtimeDir);
    sourceSync = createRemoteSourceSync({
      workspace: {
        async apply(request) { return (await ensureMachine()).workspace!.apply(request); },
        async status() { return (await ensureMachine()).workspace!.status(); },
      },
      readSource: (signal) => readRemoteSource(root, { ...sourceOptions, signal, incremental: !!remote.ref }),
      excludedReplayPaths: (paths, signal) => excludedRemoteReplayPaths(root, paths, { ...sourceOptions, signal }),
      async clearReplacedDirectories(paths, signal) { await clearRemoteReplacedDirectories(await ensureMachine(), paths, signal); },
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
          { [updated.portName]: REMOTE_LEGACY_TARGET_PORT }, ".localhost", stateDir);
        if (trusted.config.project.id !== receipt.projectId || trusted.config.runtimeDir !== loaded.config.runtimeDir ||
          updated.portName !== profile.portName || updated.processName !== profile.processName || JSON.stringify(changedRoutes) !== JSON.stringify(routes)) {
          throw new Error("The manifest changed runtime identity or routing. Run devroll down before starting it again.");
        }
        validatedProfile = updated;
        profileDigest = digest;
      },
      onApplying({ changedPaths, recovering }) {
        const state = remoteApplyState(changedPaths, profile.manifest, !!remote.sourceDigest, recovering);
        if (state === "committing") gate.setState({ state });
        else invalidate(state);
      },
      onVerified: synchronize,
      onError(error) {
        if (signal.aborted) return;
        const errorCode = (error as { code?: string })?.code;
        const expired = remote.expiresAt !== undefined && remote.expiresAt <= Date.now();
        const copyRefused = errorCode === "TRANSFER_FAILED" || errorCode === "PATH_OUTSIDE";
        invalidate(expired ? "expired" : copyRefused ? "copy-failed" : "disconnected");
        if (errorCode === "NOT_FOUND" || errorCode === "MACHINE_LOST") machine = undefined;
        if (remote.notFound) {
          void persist("degraded", `Preview unavailable. Run devroll up --on ${remote.machine} to recover.`).catch(() => {});
        } else {
          const reason = errorCode === "DEVFN_MANIFEST_UNTRUSTED" || (error instanceof Error && /manifest is not trusted/i.test(error.message))
            ? `Review the changed manifest and run devroll up --on ${remote.machine} --trust.`
            : expired ? `Preview expired. Run devroll up --on ${remote.machine}.`
            : error instanceof DevFnError || (error instanceof Error && error.message.startsWith("The manifest changed runtime identity")) ? error.message
            : "The remote preview has not verified its latest state.";
          void persist(remoteSyncFailureState(error, published), reason).catch(() => {});
        }
      },
      onInvalidated(event) {
        if (event === "change") gate.setState({ state: "pending" });
        else invalidate("disconnected");
      },
      watch: watchRemoteSource(root, affectsSource),
    });
    sourceSync.start();
    heartbeat = setInterval(() => {
      if (signal.aborted) return;
      repairingRoute ??= proxy.repairRemoteRoute(receipt.routes[0], signal)
        .catch(() => {}).finally(() => { repairingRoute = undefined; });
      if (!ready || !forward || !machine?.service || activeProbe) return;
      const active = forward;
      const service = machine.service;
      activeProbe = true;
      void probeRemoteService(() => service.status(), { port: active.port, signal }).then((status) => {
        if (status.state !== "running" || status.launchId !== remote.launchId || status.bootId !== remote.bootId) {
          throw new Error("The verified remote service changed.");
        }
      }).catch(() => {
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
      await persist("failed", error instanceof DevFnError || error instanceof ProxyError || error instanceof ProxySettingsError ? error.message :
        "The remote preview could not start. Check the machine registration and view the runtime status.");
    }
  } finally {
    clearInterval(heartbeat);
    await repairingRoute;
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
  if (root && manifest && stateDir && instanceId && runtime && invocation && await launchAuthorized()) await run();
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
