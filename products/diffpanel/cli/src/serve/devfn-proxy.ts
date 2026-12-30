import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ADMIN_PORT_ENV, allocateEphemeralPort, defaultStateDir, effectiveProxySettings, FilePortRegistry,
  FIXED_PUBLIC_ORIGIN_PORT, forwardTargetPortFor, HTTP_PORT_ENV, HTTPS_PORT_ENV, isAttachLocalNameClaim,
  type ProxySettings, readLocalNameClaims, type StoredLocalNameClaim, withFileLock, withRoutingLock, writeLocalNameClaims,
} from "@devroll/dev/ports";
import {
  processGroupStatus, processIdentityStatus, startedProcessBirthSignature, stopProcessGroup,
} from "@devroll/dev/processes";
import { CaddyProxyController, readSupervisorRecord } from "@devroll/dev/proxy";
import {
  attach, AttachError, type AttachFallback, type AttachHandle, type AttachOptions, type PlainNames, validateAttachName,
} from "@devroll/dev/proxy/attach";

/** The https port of the address without DevFn's setup. No administrator is needed to use it. */
const FALLBACK_HTTPS_PORT = 8443;
const MAX_PORT_ATTEMPTS = 10;
/** `serve --stop` waits 5 s in all, of which the daemon may first take 2 s to end its open requests. */
const GIVE_UP_AFTER_FAILURE_MS = 2_500;
/** The time in which the proxy may end by itself before it is forced to. */
const PROXY_STOP_MS = 1_500;
/** Enough for a peer `serve`'s Caddy startup and route health probe to finish before this one gives up waiting. */
const OWNERSHIP_LOCK_TIMEOUT_MS = 30_000;
/**
 * Messages from DevFn's proxy activation when its shared listeners fail to bind or start (for example another service
 * holds port 443 or 80, or a non-DevFn Caddy holds the admin port).
 */
const LISTENER_START_FAILURE =
  /Caddy listener port \d+ is (?:occupied|unavailable)|Unable to start the DevFn-owned Caddy proxy and confirm its listeners|(?:Caddy admin listener on port \d+ is missing or owned|non-DevFn Caddy admin endpoint is already running|admin port .* is (?:held|occupied))/;
// DevFn can refuse a listener lease before it writes a claim or route, even while its shared proxy runs.
const PROXY_LISTENER_LEASE = /^(?:\S+ is not available: )?Proxy listener port \d+ is leased by /;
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
    fallback: true, settingsAccess: "open", reason, release: () => Promise.resolve(),
  };
}

function canRetryOnOwnProxy(reason: string, hostname: string): boolean {
  if (reason.toLowerCase().includes(`${hostname} is held by `)) return false;
  if (UNSAFE_TO_RETRY.test(reason)) return false;
  return LISTENER_START_FAILURE.test(reason) || PROXY_LISTENER_LEASE.test(reason);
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
        : `DevFn instance ${held.instanceId}${recorded ? "" : ", which has no lifecycle record; run devroll dev ports gc if it has ended"}`;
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
 * settings, while Diffpanel's separate 8443 proxy serves the route. It takes both records: `devroll dev attach` honours the
 * claim in `local-names.json` alone, but `devroll up` only one whose invocation is live in `registry.json`.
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
 *   retrying on Diffpanel's own 8443 proxy for a listener lease or if an unstarted shared proxy's admin or listener
 *   port is blocked.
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
  if (shared.running && !PROXY_LISTENER_LEASE.test(reason)) return keepOriginal();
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
  if (left.running) return proxyEnvironment(left.settings);

  const reserved = [FALLBACK_HTTPS_PORT, FIXED_PUBLIC_ORIGIN_PORT, forwardTargetPortFor()];
  const adminPort = await allocateOwnProxyPort(reserved);
  const httpPort = await allocateOwnProxyPort([...reserved, adminPort]);
  return proxyEnvironment({ adminPort, httpPort, httpsPort: FALLBACK_HTTPS_PORT });
}

async function allocateOwnProxyPort(excluded: readonly (number | undefined)[]): Promise<number> {
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const port = await allocateEphemeralPort();
    if (!excluded.includes(port)) return port;
  }
  throw new Error(`Could not allocate a distinct port for Diffpanel's own proxy after ${MAX_PORT_ATTEMPTS} attempts.`);
}

/** A DevFn proxy with its own state and ports, which runs only while Diffpanel uses it. Takes over `sharedClaim`. */
async function attachToOwnProxy(
  target: Target, stateDir: string, env: NodeJS.ProcessEnv, sharedClaim: SharedNameClaim,
): Promise<AttachHandle> {
  let stopAskedAt: number | undefined;
  target.signal?.addEventListener("abort", () => { stopAskedAt = performance.now(); }, { once: true });
  const giveUp = (releaseRoute?: () => Promise<void>) =>
    giveUpOwnProxy(stateDir, env, sharedClaim, stopAskedAt ?? performance.now(), releaseRoute);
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
    // Unless its rollback failed too, nothing has failed yet that would limit the wait for the cleanup.
    const rollbackFailed = error instanceof AttachError && error.details?.cleanupPending === true;
    await giveUp(rollbackFailed ? () => Promise.reject(error) : undefined).catch(() => undefined);
    throw error;
  }
}

/**
 * Takes the route away, then stops the proxy, then frees the shared name. Every step runs even when an earlier one
 * fails; the first error is the one to report. The shared name stays claimed while this process's route is left, also
 * after the proxy has stopped: DevFn can start the proxy again for that route, beside another project with the name.
 *
 * Without a failure every step is awaited to its end. After one, the wait for the rest is limited, counted from
 * `askedAt` on the `performance.now()` clock. The steps still go on in their order, each under DevFn's lock until it
 * has ended, so that no late signal reaches a proxy that another command uses by then.
 */
async function giveUpOwnProxy(
  stateDir: string, env: NodeJS.ProcessEnv, sharedClaim: SharedNameClaim, askedAt: number,
  releaseRoute?: () => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  let noteFailure = () => {};
  const failure = new Promise<void>((resolve) => { noteFailure = resolve; });
  const succeeds = async (step: () => Promise<void>) => {
    try {
      await step();
      return true;
    } catch (error) {
      errors.push(error);
      noteFailure();
      return false;
    }
  };
  const allSteps = async () => {
    const routeReleased = releaseRoute !== undefined && await succeeds(releaseRoute);
    await succeeds(() => stopUnusedProxy(stateDir, env));
    // A step can also fail after the route is gone, or a failed attach can have removed it itself.
    if (routeReleased || !await ownRouteKeepsName(stateDir, env)) await succeeds(() => sharedClaim.release());
  };
  await Promise.race([
    allSteps(),
    failure.then(() => sleep(Math.max(0, askedAt + GIVE_UP_AFTER_FAILURE_MS - performance.now()), undefined, { ref: false })),
  ]);
  if (errors.length > 0) throw errors[0];
}

/**
 * Whose routes the separate proxy has, in committed or unfinished state. Reads the files only: `routes()` first
 * finishes an interrupted change through Caddy, which fails just when DevFn could not remove a route. DevFn removes an
 * attach's claim only after its route, so a route of this process still has a claim with its process ID.
 */
async function routeOwners(stateDir: string, env: NodeJS.ProcessEnv): Promise<{ own: boolean; others: boolean }> {
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
  await proxy.assertProxyShareable();
  const routed = await proxy.routedInstanceIds();
  if (routed.length === 0) return { own: false, others: false };
  const { claims } = await readLocalNameClaims(stateDir);
  const claimed = new Set(claims.filter((claim) => isAttachLocalNameClaim(claim) && claim.pid === process.pid)
    .map((claim) => claim.instanceId));
  const own = routed.filter((id) => claimed.has(id));
  return { own: own.length > 0, others: own.length < routed.length };
}

/** State that cannot be read counts as a route. Beside another instance's route, the own one does not keep the name. */
async function ownRouteKeepsName(stateDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    if (!await exists(stateDir)) return false;
    const { own, others } = await withRoutingLock(stateDir, () => routeOwners(stateDir, env));
    return own && !others;
  } catch {
    return true;
  }
}

/**
 * Stops the proxy unless another `serve` still has its name there. A route that this process could not remove does not
 * keep it running, but DevFn's supervisor would start the proxy again for that route, so the recorded one is stopped
 * too. DevFn itself keeps a proxy without routes running, and its supervisor then ends by itself.
 */
async function stopUnusedProxy(stateDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!await exists(stateDir)) return;
  // Every route change and every start of the proxy takes this lock, so neither can happen before the stop ends.
  await withRoutingLock(stateDir, async () => {
    const { own, others } = await routeOwners(stateDir, env);
    if (others) return;
    const { owner } = await effectiveProxySettings(stateDir, env);
    const supervisor = own ? await readSupervisorRecord(stateDir) : undefined;
    const stops: Promise<void>[] = [];
    if (supervisor) stops.push(stopProcessGroup(supervisor, "the supervisor of Diffpanel's local proxy", PROXY_STOP_MS));
    if (owner) stops.push(stopProcessGroup(owner, "Diffpanel's local proxy", PROXY_STOP_MS));
    const failed = (await Promise.allSettled(stops)).find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  });
}
