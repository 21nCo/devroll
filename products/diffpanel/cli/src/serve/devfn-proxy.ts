import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ADMIN_PORT_ENV, allocateEphemeralPort, defaultStateDir, effectiveProxySettings, FilePortRegistry, HTTP_PORT_ENV,
  HTTPS_PORT_ENV, isAttachLocalNameClaim, parsePersistedProxyRoutes, type PersistedProxyRoute, type ProxySettings,
  readLocalNameClaims, withFileLock, withRoutingLock,
} from "@devfn/ports";
import { processGroupStatus, processIdentityStatus, stopProcessGroup } from "@devfn/processes";
import { CaddyProxyController } from "@devfn/proxy";
import {
  attach, type AttachFallback, type AttachHandle, type AttachOptions, type PlainNames,
} from "@devfn/proxy/attach";

/** The https port of the address without DevFn's setup. No administrator is needed to use it. */
const FALLBACK_HTTPS_PORT = 8443;
/** Leaves the rest of the 5 s that `serve --stop` waits to the release of the name. */
const PROXY_STOP_MS = 1_500;
/** Enough for a peer `serve`'s Caddy startup and route health probe to finish before this one gives up waiting. */
const OWNERSHIP_LOCK_TIMEOUT_MS = 30_000;
/**
 * Messages from DevFn's proxy activation when its shared listeners fail to bind or start (for example another service
 * holds port 443 or 80). Other fallbacks (a held name, a leased target port, unreadable state, or an uncertain reload)
 * must not bypass the shared state folder.
 */
const LISTENER_START_FAILURE =
  /Caddy listener port \d+ is (?:occupied|unavailable)|Unable to start the DevFn-owned Caddy proxy and confirm its listeners|(?:Caddy admin listener on port \d+ is missing or owned|non-DevFn Caddy admin endpoint is already running|admin port .* is (?:held|occupied))/;
const UNSAFE_TO_RETRY = /(?:rollback failed|may already serve)/i;

type Target = Pick<AttachOptions, "name" | "port" | "signal">;
export type Attached = AttachHandle | AttachFallback;

function proxyEnvironment({ adminPort, httpPort, httpsPort }: ProxySettings): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [ADMIN_PORT_ENV]: String(adminPort), [HTTP_PORT_ENV]: String(httpPort), [HTTPS_PORT_ENV]: String(httpsPort),
  };
}

function needsPrivilegedPort({ adminPort, httpPort, httpsPort }: ProxySettings): boolean {
  return adminPort < 1024 || httpPort < 1024 || httpsPort < 1024;
}

function hostnameOf(name: string): string {
  return name.endsWith(".localhost") ? name.toLowerCase() : `${name.toLowerCase()}.localhost`;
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
 * Checks one DevFn state folder for a live holder of `hostname` without creating the folder. Keeps Diffpanel's
 * separate proxy and DevFn's shared proxy from both claiming the same name at once.
 */
async function findLiveNameHolder(stateDir: string, hostname: string, signal?: AbortSignal): Promise<string | null> {
  if (!await exists(stateDir)) return null;
  return withRoutingLock(stateDir, async () => {
    const { claims } = await readLocalNameClaims(stateDir);
    const registry = new FilePortRegistry(join(stateDir, "registry.json"));
    let registryState: Awaited<ReturnType<FilePortRegistry["read"]>> | undefined;
    const readRegistry = async () => (registryState ??= await registry.read());
    const deadOrPendingAttachInstances = new Set<string>();

    for (const claim of claims) {
      if (claim.hostname.toLowerCase() !== hostname) continue;
      if (isAttachLocalNameClaim(claim)) {
        if (claim.cleanupPending) {
          deadOrPendingAttachInstances.add(claim.instanceId);
          continue;
        }
        const status = await processIdentityStatus(claim.pid, claim.birthSignature, claim.recordedAt);
        if (status === "running" || status === "unverified") {
          return `${hostname} is held by attach process pid ${claim.pid}.`;
        }
        deadOrPendingAttachInstances.add(claim.instanceId);
        continue;
      }
      const state = await readRegistry();
      const invocation = state.invocations.find((item) => item.id === claim.invocationId && item.instanceId === claim.instanceId);
      if (invocation && invocation.state !== "stopped" && invocation.state !== "failed" &&
          await registry.instanceMayRun(claim.instanceId)) {
        const runtimeNote = claim.holderRuntime ? ` (runtime ${claim.holderRuntime})` : "";
        return `${hostname} is held by the DevFn lifecycle in ${claim.holder}${runtimeNote}.`;
      }
    }

    const routeHolders = new Map<string, PersistedProxyRoute>();
    for (const file of ["proxy-routes.json", "proxy-routes.pending.json"]) {
      const text = await readFile(join(stateDir, file), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (text === undefined) continue;
      for (const route of parsePersistedProxyRoutes(JSON.parse(text))) {
        if (route.hostname.toLowerCase() === hostname) routeHolders.set(route.id, route);
      }
    }
    for (const held of routeHolders.values()) {
      if (deadOrPendingAttachInstances.has(held.instanceId)) continue;
      if (held.serviceProcess !== undefined) {
        const status = await processGroupStatus(held.serviceProcess.pid, held.serviceProcess.birthSignature);
        if (status === "running" || status === "unverified") {
          return `${hostname} is held by service process pid ${held.serviceProcess.pid} (${held.instanceId}).`;
        }
        continue;
      }
      const state = await readRegistry();
      const recorded = state.invocations.some((item) => item.instanceId === held.instanceId);
      if (!recorded || await registry.instanceMayRun(held.instanceId)) {
        const where = held.holder
          ? `the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}`
          : `DevFn instance ${held.instanceId}${recorded ? "" : ", which has no lifecycle record; run devfn ports gc if it has ended"}`;
        return `${hostname} is held by ${where}.`;
      }
    }
    return null;
  }, signal ? { signal } : {});
}

/**
 * Claims `target.name` through DevFn while keeping one live owner across DevFn's shared proxy and Diffpanel's own
 * 8443 proxy.
 * - With setup ready, uses DevFn's shared proxy first; if its listeners cannot start (for example another service
 *   occupies port 443 or 80), tries Diffpanel's own 8443 proxy before falling back to loopback.
 * - Without setup, reuses a running shared proxy or starts it when all of its configured ports are 1024 or above.
 *   Otherwise (such as Linux defaults 80 and 443, or only `DEVFN_PROXY_HTTPS_PORT=8443` leaving HTTP on 80), runs a
 *   separate proxy on 8443 so DevFn's shared proxy and its settings stay untouched.
 */
export async function attachToDevFn(target: Target, plainNames: PlainNames): Promise<Attached> {
  const hostname = hostnameOf(target.name);
  const sharedDir = defaultStateDir(process.env);
  const ownDir = `${sharedDir}-diffpanel`;
  await mkdir(dirname(sharedDir), { recursive: true, mode: 0o700 });
  return withFileLock(`${ownDir}.lock`, async () => {
    if (plainNames.ready) {
      const ownHolder = await findLiveNameHolder(ownDir, hostname, target.signal);
      if (ownHolder) return heldFallback(target, hostname, ownHolder);
      const attached = await attach({ ...target, plainNames });
      if (!attached.fallback) return attached;
      if (target.signal?.aborted || !canRetryOnOwnProxy(attached.reason, hostname)) return attached;
      const shared = await effectiveProxySettings(sharedDir, process.env);
      if (shared.running) return attached;
      const sharedHolder = await findLiveNameHolder(sharedDir, hostname, target.signal);
      if (sharedHolder) return heldFallback(target, hostname, sharedHolder);
      try {
        const own = await attachToOwnProxy(target, ownDir);
        if ((own as Attached).fallback) return attached;
        return { ...own, reason: own.reason ?? attached.reason };
      } catch (error) {
        if (target.signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const detail = message && !attached.reason.includes(message) ? ` ${message}` : "";
        return { ...attached, reason: `${attached.reason}${detail}` };
      }
    }

    const { running, settings } = await effectiveProxySettings(sharedDir, process.env);
    if (!running && needsPrivilegedPort(settings)) {
      const sharedHolder = await findLiveNameHolder(sharedDir, hostname, target.signal);
      if (sharedHolder) return heldFallback(target, hostname, sharedHolder);
      return attachToOwnProxy(target, ownDir);
    }
    const ownHolder = await findLiveNameHolder(ownDir, hostname, target.signal);
    if (ownHolder) return heldFallback(target, hostname, ownHolder);
    return attach({ ...target, env: proxyEnvironment(settings) });
  }, { timeoutMs: OWNERSHIP_LOCK_TIMEOUT_MS, ...(target.signal ? { signal: target.signal } : {}) });
}

/** A DevFn proxy with its own state and ports, which runs only while Diffpanel uses it. */
async function attachToOwnProxy(target: Target, stateDir: string): Promise<AttachHandle> {
  // One that a killed `serve` left behind keeps its ports.
  const left = await effectiveProxySettings(stateDir, process.env);
  const env = proxyEnvironment(left.running ? left.settings : {
    adminPort: await allocateEphemeralPort(), httpPort: await allocateEphemeralPort(), httpsPort: FALLBACK_HTTPS_PORT,
  });
  try {
    const handle = await attach({ ...target, stateDir, env });
    return {
      ...handle,
      async release() {
        await handle.release();
        await stopUnusedProxy(stateDir, env);
      },
    };
  } catch (error) {
    // The proxy may have started before the attach failed or was cancelled. The attach error is the one to report.
    await stopUnusedProxy(stateDir, env).catch(() => undefined);
    throw error;
  }
}

/** Stops the proxy unless another `serve` still has its name there. DevFn itself keeps a proxy without routes running. */
async function stopUnusedProxy(stateDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!await exists(stateDir)) return;
  // Every route change takes this lock, so none can be added between the check and the stop.
  await withRoutingLock(stateDir, async () => {
    const { running, owner } = await effectiveProxySettings(stateDir, env);
    if (!running || !owner) return;
    const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
    if ((await proxy.routes()).length > 0) return;
    await stopProcessGroup(owner, "Diffpanel's local proxy", PROXY_STOP_MS);
  });
}
