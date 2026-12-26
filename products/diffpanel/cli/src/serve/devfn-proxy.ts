import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ADMIN_PORT_ENV, allocateEphemeralPort, defaultStateDir, effectiveProxySettings, FilePortRegistry, HTTP_PORT_ENV,
  HTTPS_PORT_ENV, isAttachLocalNameClaim, type ProxySettings, readLocalNameClaims, type StoredLocalNameClaim,
  withFileLock, withRoutingLock, writeLocalNameClaims,
} from "@devfn/ports";
import {
  processGroupStatus, processIdentityStatus, startedProcessBirthSignature, stopProcessGroup,
} from "@devfn/processes";
import {
  CaddyProxyController, PROXY_SUPERVISOR_FILE, type ProxySupervisorRecord, readSupervisorRecord,
} from "@devfn/proxy";
import {
  attach, type AttachFallback, type AttachHandle, type AttachOptions, type PlainNames, validateAttachName,
} from "@devfn/proxy/attach";

/** The https port of the address without DevFn's setup. No administrator is needed to use it. */
const FALLBACK_HTTPS_PORT = 8443;
/** `serve --stop` waits 5 s in all, of which the daemon may first take 2 s to end its open requests. */
const GIVE_UP_MS = 2_500;
/** The time in which the proxy may end by itself before it is forced to. */
const PROXY_STOP_MS = 1_500;
/** Enough for a peer `serve`'s Caddy startup and route health probe to finish before this one gives up waiting. */
const OWNERSHIP_LOCK_TIMEOUT_MS = 30_000;
/**
 * Messages from DevFn's proxy activation when its shared listeners fail to bind, lease or start (for example another
 * service holds port 443 or 80, a DevFn service leases a proxy listener port, or a non-DevFn Caddy holds the admin
 * port). Other fallbacks (a held name, a leased target port, unreadable state, or an uncertain reload) must not bypass
 * the shared state folder.
 */
const LISTENER_START_FAILURE =
  /Caddy listener port \d+ is (?:occupied|unavailable)|Proxy listener port \d+ is leased by |Unable to start the DevFn-owned Caddy proxy and confirm its listeners|(?:Caddy admin listener on port \d+ is missing or owned|non-DevFn Caddy admin endpoint is already running|admin port .* is (?:held|occupied))/;
const UNSAFE_TO_RETRY = /(?:rollback failed|may already serve)/i;

type Target = Pick<AttachOptions, "name" | "port" | "signal">;
export type Attached = AttachHandle | AttachFallback;

interface SharedNameClaim {
  release(): Promise<void>;
}

function proxyEnvironment({ adminPort, httpPort, httpsPort }: ProxySettings): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [ADMIN_PORT_ENV]: String(adminPort), [HTTP_PORT_ENV]: String(httpPort), [HTTPS_PORT_ENV]: String(httpsPort),
  };
}

function needsPrivilegedPort({ adminPort, httpPort, httpsPort }: ProxySettings): boolean {
  return adminPort < 1024 || httpPort < 1024 || httpsPort < 1024;
}

function heldFallback(target: Target, hostname: string, reason: string): AttachFallback {
  const url = `http://${hostname}:${target.port}`;
  return {
    name: target.name, hostname, url, urls: [url], targetHost: "127.0.0.1", targetPort: target.port,
    fallback: true, reason, release: () => Promise.resolve(),
  };
}

function canRetryOnOwnProxy(reason: string, hostname: string): boolean {
  if (reason.toLowerCase().includes(`${hostname} is held by `)) return false;
  if (UNSAFE_TO_RETRY.test(reason)) return false;
  return LISTENER_START_FAILURE.test(reason);
}

function combineReason(primary: string, secondary: unknown): string {
  const message = secondary instanceof Error ? secondary.message : String(secondary);
  const detail = message && !primary.includes(message) ? ` ${message}` : "";
  return `${primary}${detail}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Inspects one DevFn state folder under its routing lock for a live holder of `hostname`, returning the claims to keep
 * when writing a new claim for `hostname`. Claims for other hostnames stay untouched, and so do attach claims whose
 * process has ended or whose cleanup is pending: DevFn's sweep needs them to remove their route and registration.
 */
async function inspectStateDirClaims(stateDir: string, hostname: string): Promise<{
  holder: string | null;
  keptClaims: StoredLocalNameClaim[];
}> {
  const { claims } = await readLocalNameClaims(stateDir);
  const registry = new FilePortRegistry(join(stateDir, "registry.json"));
  let registryState: Awaited<ReturnType<FilePortRegistry["read"]>> | undefined;
  const readRegistry = async () => (registryState ??= await registry.read());
  const deadOrPendingAttachInstances = new Set<string>();
  const keptClaims: StoredLocalNameClaim[] = [];

  for (const claim of claims) {
    if (claim.hostname.toLowerCase() !== hostname) {
      keptClaims.push(claim);
      continue;
    }
    if (isAttachLocalNameClaim(claim)) {
      if (claim.cleanupPending) {
        deadOrPendingAttachInstances.add(claim.instanceId);
        keptClaims.push(claim);
        continue;
      }
      const status = await processIdentityStatus(claim.pid, claim.birthSignature, claim.recordedAt);
      if (status === "running" || status === "unverified") {
        return { holder: `${hostname} is held by attach process pid ${claim.pid}.`, keptClaims };
      }
      deadOrPendingAttachInstances.add(claim.instanceId);
      keptClaims.push(claim);
      continue;
    }
    const state = await readRegistry();
    const invocation = state.invocations.find((item) => item.id === claim.invocationId && item.instanceId === claim.instanceId);
    if (invocation && invocation.state !== "stopped" && invocation.state !== "failed" &&
        await registry.instanceMayRun(claim.instanceId)) {
      const runtimeNote = claim.holderRuntime ? ` (runtime ${claim.holderRuntime})` : "";
      return { holder: `${hostname} is held by the DevFn lifecycle in ${claim.holder}${runtimeNote}.`, keptClaims };
    }
  }

  const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: process.env });
  const routeHolders = await proxy.hostnameHolders([hostname], "");
  for (const held of routeHolders) {
    if (deadOrPendingAttachInstances.has(held.instanceId)) continue;
    if (held.serviceProcess !== undefined) {
      const status = await processGroupStatus(held.serviceProcess.pid, held.serviceProcess.birthSignature);
      if (status === "running" || status === "unverified") {
        return { holder: `${hostname} is held by service process pid ${held.serviceProcess.pid} (${held.instanceId}).`, keptClaims };
      }
      continue;
    }
    const state = await readRegistry();
    const recorded = state.invocations.some((item) => item.instanceId === held.instanceId);
    if (!recorded || await registry.instanceMayRun(held.instanceId)) {
      const where = held.holder
        ? `the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}`
        : `DevFn instance ${held.instanceId}${recorded ? "" : ", which has no lifecycle record; run devfn ports gc if it has ended"}`;
      return { holder: `${hostname} is held by ${where}.`, keptClaims };
    }
  }
  return { holder: null, keptClaims };
}

/**
 * Checks one DevFn state folder for a live holder of `hostname` without creating the folder. Keeps Diffpanel's
 * separate proxy and DevFn's shared proxy from both claiming the same name at once.
 */
async function findLiveNameHolder(stateDir: string, hostname: string, signal?: AbortSignal): Promise<string | null> {
  if (!await exists(stateDir)) return null;
  return withRoutingLock(stateDir, async () => {
    const { holder } = await inspectStateDirClaims(stateDir, hostname);
    return holder;
  }, signal ? { signal } : {});
}

/**
 * Refuses a daemon port that a running DevFn lifecycle leases, as DevFn's own attach does for the state folder it uses.
 * Callers hold the folder's routing lock.
 */
async function assertTargetPortNotLeased(registry: FilePortRegistry, port: number): Promise<void> {
  const { allocations } = await registry.read();
  for (const lease of allocations) {
    if (lease.port !== port || lease.protocol !== "tcp" || (lease.state !== "active" && lease.state !== "planned")) continue;
    if (await registry.instanceMayRun(lease.instanceId)) {
      throw new Error(`Port ${port} is leased by running DevFn lifecycle ${lease.instanceId} (service ${lease.service}).`);
    }
  }
}

/**
 * Reserves `hostname` in DevFn's shared state the way DevFn's own attach does, without touching its shared proxy or
 * settings, while Diffpanel's separate 8443 proxy serves the route. It takes both records: `devfn attach` honours the
 * claim in `local-names.json` alone, but `devfn up` only one whose invocation is live in `registry.json`.
 */
async function reserveSharedName(
  sharedDir: string, name: string, hostname: string, target: Target,
): Promise<{ held: string } | { claim: SharedNameClaim }> {
  const pid = process.pid;
  const birthSignature = await startedProcessBirthSignature(pid);
  target.signal?.throwIfAborted();
  if (!birthSignature) {
    throw new Error(`Could not read process start identity for PID ${pid}.`);
  }
  const instanceId = `attach-${name}-pid-${pid}-${randomUUID().slice(0, 8)}`;
  const invocationId = randomUUID();
  const recordedAt = new Date().toISOString();
  const url = `https://${hostname}:${FALLBACK_HTTPS_PORT}`;
  const entry: StoredLocalNameClaim = {
    hostname,
    instanceId,
    invocationId,
    holder: `attach (pid ${pid})`,
    kind: "attach",
    pid,
    birthSignature,
    recordedAt,
    targetHost: "127.0.0.1",
    targetPort: target.port,
    tls: "internal",
    url,
    urls: [url],
  };

  const registry = new FilePortRegistry(join(sharedDir, "registry.json"));
  const own = (claim: StoredLocalNameClaim) => claim.instanceId === instanceId && claim.invocationId === invocationId;
  let released = false;
  let inFlight: Promise<void> | undefined;
  const release = () => {
    if (released) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (!await exists(sharedDir)) {
        released = true;
        return;
      }
      await withRoutingLock(sharedDir, async () => {
        await registry.release({ invocationId });
        const { claims } = await readLocalNameClaims(sharedDir);
        if (claims.some(own)) {
          await writeLocalNameClaims(sharedDir, claims.filter((claim) => !own(claim)));
        }
        released = true;
      });
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  };

  let reserved = false;
  try {
    const held = await withRoutingLock(sharedDir, async () => {
      target.signal?.throwIfAborted();
      const sharedProxy = new CaddyProxyController(sharedDir, undefined, undefined, undefined, undefined, { env: process.env });
      await sharedProxy.assertProxyShareable();
      const { holder, keptClaims } = await inspectStateDirClaims(sharedDir, hostname);
      if (holder) return holder;
      await assertTargetPortNotLeased(registry, target.port);
      target.signal?.throwIfAborted();
      // No `proxyListenerPorts`: the shared proxy's listeners stay free for DevFn.
      await registry.reserve({
        projectId: "attach", instanceId, invocationId, profile: "attach", requests: [],
        owners: [{ node: "attach", process: { pid, birthSignature, recordedAt } }],
        initialState: "ready",
      });
      reserved = true;
      await writeLocalNameClaims(sharedDir, [...keptClaims, entry]);
      return null;
    }, target.signal ? { signal: target.signal } : {});
    return held ? { held } : { claim: { release } };
  } catch (error) {
    if (reserved) await release().catch(() => undefined);
    throw error;
  }
}

/**
 * Claims `target.name` through DevFn while keeping one live owner across DevFn's shared proxy and Diffpanel's own
 * 8443 proxy.
 * - With setup ready, uses DevFn's shared proxy first; if its listeners cannot start (for example another service
 *   occupies port 443 or 80, or a DevFn service leases a proxy listener port), tries Diffpanel's own 8443 proxy
 *   before falling back to loopback.
 * - Without setup, reuses a running shared proxy or starts it when all of its configured ports are 1024 or above,
 *   retrying on Diffpanel's own 8443 proxy if an unstarted shared proxy's admin or listener port is blocked.
 *   Otherwise (such as Linux defaults 80 and 443, or only `DEVFN_PROXY_HTTPS_PORT=8443` leaving HTTP on 80), runs a
 *   separate proxy on 8443 so DevFn's shared proxy and its settings stay untouched while holding a shared name claim.
 */
export async function attachToDevFn(target: Target, plainNames: PlainNames): Promise<Attached> {
  const { name, hostname } = validateAttachName(target.name);
  const sharedDir = defaultStateDir(process.env);
  const ownDir = `${sharedDir}-diffpanel`;
  await mkdir(dirname(sharedDir), { recursive: true, mode: 0o700 });
  return withFileLock(`${ownDir}.lock`, async () => {
    if (plainNames.ready) {
      const ownHolder = await findLiveNameHolder(ownDir, hostname, target.signal);
      if (ownHolder) return heldFallback(target, hostname, ownHolder);
      const attached = await attach({ ...target, plainNames });
      if (!attached.fallback) return attached;
      return retryOnOwnProxyIfListenerFailed(
        target, name, hostname, sharedDir, ownDir, attached.reason,
        () => attached,
        (ownError) => ({ ...attached, reason: combineReason(attached.reason, ownError) }),
      );
    }

    const { running, settings } = await effectiveProxySettings(sharedDir, process.env);
    if (!running && needsPrivilegedPort(settings)) {
      return claimOnOwnProxy(target, name, hostname, sharedDir, ownDir);
    }
    const ownHolder = await findLiveNameHolder(ownDir, hostname, target.signal);
    if (ownHolder) return heldFallback(target, hostname, ownHolder);
    try {
      return await attach({ ...target, env: proxyEnvironment(settings) });
    } catch (error) {
      if (target.signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      return retryOnOwnProxyIfListenerFailed(
        target, name, hostname, sharedDir, ownDir, reason,
        () => { throw error; },
        (ownError) => { throw new Error(combineReason(reason, ownError), { cause: error }); },
        combineReason(plainNames.reason, reason),
      );
    }
  }, { timeoutMs: OWNERSHIP_LOCK_TIMEOUT_MS, ...(target.signal ? { signal: target.signal } : {}) });
}

async function retryOnOwnProxyIfListenerFailed(
  target: Target,
  name: string,
  hostname: string,
  sharedDir: string,
  ownDir: string,
  reason: string,
  keepOriginal: () => Attached,
  onOwnFailure: (error: unknown) => Attached,
  fallbackReason = reason,
): Promise<Attached> {
  if (target.signal?.aborted || !canRetryOnOwnProxy(reason, hostname)) return keepOriginal();
  const shared = await effectiveProxySettings(sharedDir, process.env);
  if (shared.running) return keepOriginal();
  try {
    const own = await claimOnOwnProxy(target, name, hostname, sharedDir, ownDir);
    if (own.fallback) {
      return own.reason.toLowerCase().includes(`${hostname} is held by `) ? own : keepOriginal();
    }
    return { ...own, reason: own.reason ?? fallbackReason };
  } catch (error) {
    if (target.signal?.aborted) throw error;
    return onOwnFailure(error);
  }
}

async function claimOnOwnProxy(
  target: Target, name: string, hostname: string, sharedDir: string, ownDir: string,
): Promise<Attached> {
  const reservation = await reserveSharedName(sharedDir, name, hostname, target);
  if ("held" in reservation) return heldFallback(target, hostname, reservation.held);
  let env: NodeJS.ProcessEnv;
  try {
    env = await ownProxyEnvironment(ownDir);
  } catch (error) {
    await reservation.claim.release().catch(() => undefined);
    throw error;
  }
  return attachToOwnProxy(target, ownDir, env, reservation.claim);
}

async function ownProxyEnvironment(stateDir: string): Promise<NodeJS.ProcessEnv> {
  // One that a killed `serve` left behind keeps its ports.
  const left = await effectiveProxySettings(stateDir, process.env);
  return proxyEnvironment(left.running ? left.settings : {
    adminPort: await allocateEphemeralPort(), httpPort: await allocateEphemeralPort(), httpsPort: FALLBACK_HTTPS_PORT,
  });
}

/** A DevFn proxy with its own state and ports, which runs only while Diffpanel uses it. Takes over `sharedClaim`. */
async function attachToOwnProxy(
  target: Target, stateDir: string, env: NodeJS.ProcessEnv, sharedClaim: SharedNameClaim,
): Promise<AttachHandle> {
  let stopAskedAt: number | undefined;
  target.signal?.addEventListener("abort", () => { stopAskedAt = performance.now(); }, { once: true });
  const giveUp = (releaseRoute?: () => Promise<void>) =>
    giveUpOwnProxy(stateDir, env, sharedClaim, (stopAskedAt ?? performance.now()) + GIVE_UP_MS, releaseRoute);
  try {
    // DevFn would try a failed release again as the process ends, and start the stopped proxy for it. `serve` releases on
    // every signal and close itself.
    const handle = await attach({ ...target, stateDir, env, registerExitHandlers: false });
    if ((handle as Attached).fallback) {
      await sharedClaim.release().catch(() => undefined);
      return handle;
    }
    return { ...handle, release: () => giveUp(() => handle.release()) };
  } catch (error) {
    // The proxy may have started before the attach failed or was cancelled. The attach error is the one to report.
    await giveUp().catch(() => undefined);
    throw error;
  }
}

/**
 * Takes the route away, then stops the proxy, then frees the shared name. Every step runs even when an earlier one
 * fails; the first error is the one to report. The shared name stays claimed while this process's route may still be
 * served: another project could otherwise take a name that the separate proxy still answers for.
 *
 * Only the wait ends at `deadline` (on the `performance.now()` clock). The steps go on in their order, each under
 * DevFn's lock until it has ended, so that no late signal reaches a proxy that another command uses by then.
 */
async function giveUpOwnProxy(
  stateDir: string, env: NodeJS.ProcessEnv, sharedClaim: SharedNameClaim, deadline: number,
  releaseRoute?: () => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  const succeeds = async (step: () => Promise<void>) => {
    try {
      await step();
      return true;
    } catch (error) {
      errors.push(error);
      return false;
    }
  };
  const allSteps = async () => {
    const routeReleased = releaseRoute !== undefined && await succeeds(releaseRoute);
    const proxyStopped = await succeeds(() => stopUnusedProxy(stateDir, env));
    // A step can also fail after the route is gone, or a failed attach can have removed it itself.
    if (routeReleased || proxyStopped || !await mayHaveOwnRoute(stateDir, env)) await succeeds(() => sharedClaim.release());
    return true;
  };
  const steps = allSteps();
  const ended = await Promise.race([steps, sleep(Math.max(0, deadline - performance.now()), false, { ref: false })]);
  if (errors.length > 0) throw errors[0];
  if (!ended) {
    // The caller of a failed attach reports the attach error instead.
    if (releaseRoute) {
      void steps.then(() => {
        if (errors.length > 0) process.stderr.write(`diffpanel: could not release the local proxy: ${String(errors[0])}\n`);
      });
    }
    throw new Error("Diffpanel's local proxy did not stop in time.");
  }
}

interface RouteOwners {
  readonly own: boolean;
  /** DevFn starts its supervisor only after it has committed a route. */
  readonly ownCommitted: boolean;
  readonly others: boolean;
}

/**
 * Whose routes the separate proxy has, in committed or unfinished state. Reads the files only: `routes()` first
 * finishes an interrupted change through Caddy, which fails just when DevFn could not remove a route. DevFn removes an
 * attach's claim only after its route, so a route of this process still has a claim with its process ID.
 */
async function routeOwners(stateDir: string, env: NodeJS.ProcessEnv): Promise<RouteOwners> {
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
  await proxy.assertProxyShareable();
  const routed = await proxy.routedInstanceIds();
  if (routed.length === 0) return { own: false, ownCommitted: false, others: false };
  const { claims } = await readLocalNameClaims(stateDir);
  const claimed = new Set(claims.filter((claim) => isAttachLocalNameClaim(claim) && claim.pid === process.pid)
    .map((claim) => claim.instanceId));
  const own = routed.filter((id) => claimed.has(id));
  const states = await Promise.all(own.map((id) => proxy.instanceRouteState(id)));
  return {
    own: own.length > 0, ownCommitted: states.some(({ committed }) => committed.length > 0), others: own.length < routed.length,
  };
}

/** State that cannot be read counts as a route. */
async function mayHaveOwnRoute(stateDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    return await withRoutingLock(stateDir, async () => (await routeOwners(stateDir, env)).own);
  } catch {
    return true;
  }
}

/**
 * Stops the proxy unless another `serve` still has its name there. A route that this process could not remove does not
 * keep it running, but DevFn's supervisor would start the proxy again for that route, so it is stopped too. DevFn itself
 * keeps a proxy without routes running, and its supervisor then ends by itself.
 *
 * Fails when a process may be left that DevFn has not recorded: it starts both processes before it records them.
 */
async function stopUnusedProxy(stateDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!await exists(stateDir)) return;
  // Every route change and every restart by the supervisor takes this lock, so neither can happen before the stop ends.
  await withRoutingLock(stateDir, async () => {
    const { own, ownCommitted, others } = await routeOwners(stateDir, env);
    if (others) return;
    const { owner, running } = await effectiveProxySettings(stateDir, env);
    const supervisor = own ? await readSupervisorRecord(stateDir) : undefined;
    // While the route was never committed, a record of an ended proxy can be older than the one that was started for it.
    const proxyKnown = own ? running || (ownCommitted && owner !== null)
      : owner !== null || !await exists(join(stateDir, "proxy-owner.json"));
    // Also with supervision turned off here: another DevFn command may have started a supervisor for this route.
    const supervisorKnown = !own || (ownCommitted
      ? supervisor !== undefined && await supervises(supervisor)
      : supervisor !== undefined || !await exists(join(stateDir, PROXY_SUPERVISOR_FILE)));

    const stops: Promise<void>[] = [];
    if (supervisor) stops.push(stopProcessGroup(supervisor, "the supervisor of Diffpanel's local proxy", PROXY_STOP_MS));
    if (owner) stops.push(stopProcessGroup(owner, "Diffpanel's local proxy", PROXY_STOP_MS));
    const failed = (await Promise.allSettled(stops)).find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    if (!proxyKnown || !supervisorKnown) {
      throw new Error(`Diffpanel's local proxy may still run: its processes are not all recorded in ${stateDir}.`);
    }
  });
}

/** Whether the record is of a supervisor at work. Otherwise a newer one may run that DevFn could not record. */
async function supervises({ state, pid, birthSignature, startedAt }: ProxySupervisorRecord): Promise<boolean> {
  if (state !== "watching" && state !== "restarting") return false;
  const status = await processIdentityStatus(pid, birthSignature, startedAt);
  return status === "running" || status === "unverified";
}
