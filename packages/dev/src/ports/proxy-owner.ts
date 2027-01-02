import { readFile } from "node:fs/promises";
import path from "node:path";

import { processIdentityStatus } from "../processes/index.js";

import { proxyAdminSocket } from "./proxy-admin.js";
import { defaultProxySettings, parseRecordedProxySettings, requestedProxySettings, type ProxySettings } from "./proxy-settings.js";
import { isProcessId } from "./proxy-state.js";

/**
 * `ports` records the admin and listener ports DevFn started its Caddy with; an owner without it started with the platform defaults.
 * `protocol` is the shared-proxy protocol of the DevFn that started it (1 when absent), and `version` its package version, for messages.
 * `authority` is where that Caddy keeps the root certificate of its own authority; absent in the records of older versions.
 */
export interface ProxyOwner { pid: number; birthSignature?: string; startedAt?: string; ports?: ProxySettings; protocol?: number; version?: string; authority?: string; /** The name of the log it writes to; absent for a Caddy of an earlier release, which writes to caddy.log. */ log?: string }

export function parseProxyOwner(value: string): ProxyOwner {
  const owner: unknown = JSON.parse(value);
  if (!owner || typeof owner !== "object" || !isProcessId((owner as ProxyOwner).pid) ||
    ("birthSignature" in owner && (typeof owner.birthSignature !== "string" || owner.birthSignature.length === 0)) ||
    ("startedAt" in owner && typeof owner.startedAt !== "string") ||
    ("protocol" in owner && (!Number.isSafeInteger(owner.protocol) || (owner.protocol as number) < 1)) ||
    ("version" in owner && typeof owner.version !== "string")) {
    throw new Error("Invalid proxy owner record.");
  }
  const ports = parseRecordedProxySettings((owner as { ports?: unknown }).ports);
  // Only an absolute place says anything; without one the running Caddy is asked, as for an older record.
  const { authority, ...rest } = owner as ProxyOwner & { authority?: unknown };
  return { ...rest, ...(ports ? { ports } : {}), ...(typeof authority === "string" && path.isAbsolute(authority) ? { authority } : {}) };
}

export async function proxyOwnerStatus(owner: ProxyOwner): Promise<"active" | "dead" | "identity-mismatch" | "unverified"> {
  const status = await processIdentityStatus(owner.pid, owner.birthSignature, owner.startedAt);
  if (status === "running") return "active";
  return status === "exited" ? "dead" : status;
}

export interface EffectiveProxySettings {
  /** What every probe, render and listener check uses: the running Caddy's recorded settings, else the requested ports with this state directory's socket file. */
  settings: ProxySettings;
  /** What this invocation's environment asks for; undefined when the environment is invalid and a running Caddy's record made it unnecessary. */
  requested: ProxySettings | undefined;
  /** A DevFn Caddy is recorded and its process is, or cannot be disproved to be, alive. */
  running: boolean;
  owner: ProxyOwner | null;
}

export async function effectiveProxySettings(stateDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<EffectiveProxySettings> {
  let owner: ProxyOwner | null;
  try { owner = parseProxyOwner(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")); }
  catch { owner = null; }
  const status = owner ? await proxyOwnerStatus(owner) : "dead";
  if (owner && (status === "active" || status === "unverified")) {
    let requested: ProxySettings | undefined;
    try { requested = requestedProxySettings(env, platform); } catch { requested = undefined; }
    return { settings: owner.ports ?? defaultProxySettings(platform), requested, running: true, owner };
  }
  const requested = requestedProxySettings(env, platform);
  const adminSocket = proxyAdminSocket(stateDir, platform);
  return { settings: { ...requested, ...(adminSocket === undefined ? {} : { adminSocket }) }, requested, running: false, owner };
}
