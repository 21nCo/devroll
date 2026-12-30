import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { ProxySettings } from "./proxy-settings.js";

/** Where DevFn's Caddy takes its settings: the socket file when one is given, else the loopback TCP port. */
export type ProxyAdminEndpoint = Pick<ProxySettings, "adminPort" | "adminSocket">;

/** Bytes a socket path can have: the system's sun_path without its closing NUL. */
const maxSocketPath = (platform: NodeJS.Platform): number => platform === "linux" ? 107 : 103;

/** Whether a socket file can have this path and Caddy's configuration can name it. Node throws outside the caller's reach for a longer one. */
export const usableSocketPath = (socket: string, platform: NodeJS.Platform = process.platform): boolean =>
  Buffer.byteLength(socket) <= maxSocketPath(platform) && !/["\\{}|`\p{Cc}]/u.test(socket);

/**
 * The socket file a Caddy started for this state directory takes its settings through, in a folder of its own; none on
 * Windows. A state directory whose path is too long for a socket, or holds a character Caddy reads as syntax, gets a
 * folder in the user's temporary directory instead, or in /tmp when that path does not fit either.
 */
export function proxyAdminSocket(stateDir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32") return undefined;
  const directory = path.resolve(stateDir);
  // The name is short because a temporary directory's path can be long too.
  const name = `devfn-${createHash("sha256").update(directory).digest("hex").slice(0, 8)}`;
  return [path.join(directory, "caddy"), path.resolve(tmpdir(), name)].map((folder) => path.join(folder, "admin.sock"))
    .find((socket) => usableSocketPath(socket, platform)) ?? path.join("/tmp", name, "admin.sock");
}

/** The endpoint as Caddy's configuration names it. */
export function proxyAdminAddress(endpoint: ProxyAdminEndpoint): string {
  return endpoint.adminSocket === undefined ? `127.0.0.1:${endpoint.adminPort}` : `unix/${endpoint.adminSocket}`;
}

/** The endpoint for messages. */
export function describeProxyAdmin(endpoint: ProxyAdminEndpoint): string {
  return endpoint.adminSocket === undefined ? `port ${endpoint.adminPort}` : `socket file ${endpoint.adminSocket}`;
}

/**
 * GET one path from the endpoint; undefined when nothing answers in time. A plain request, because fetch refuses some
 * ports (for example 6000) and Caddy's origin check rejects its browser-style headers. Over a socket every Caddy
 * version accepts an empty Host, which Node replaces by "localhost" unless setHost is off.
 */
export async function requestProxyAdmin(endpoint: ProxyAdminEndpoint, requestPath: string, timeoutMs = 1000): Promise<{ status: number; body: string } | undefined> {
  const target = endpoint.adminSocket === undefined
    ? { host: "127.0.0.1", port: endpoint.adminPort, headers: { Host: `127.0.0.1:${endpoint.adminPort}` } }
    : { socketPath: endpoint.adminSocket, headers: { Host: "" }, setHost: false };
  return await new Promise((resolve) => {
    const request = http.get({ ...target, path: requestPath, agent: false, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      response.once("error", () => resolve(undefined));
    });
    request.once("error", () => resolve(undefined));
  });
}

/** The configuration a running Caddy reports, or undefined when it reports none. */
export async function readProxyConfig(endpoint: ProxyAdminEndpoint): Promise<{ config: unknown } | undefined> {
  const answer = await requestProxyAdmin(endpoint, "/config/");
  try { return answer?.status === 200 ? { config: JSON.parse(answer.body) as unknown } : undefined; } catch { return undefined; }
}

/** The root certificate of the running Caddy's local authority, or undefined when the endpoint gives none. */
export async function readProxyRootCertificate(endpoint: ProxyAdminEndpoint, timeoutMs = 2_000): Promise<string | undefined> {
  const answer = await requestProxyAdmin(endpoint, "/pki/ca/local", timeoutMs);
  let root: unknown;
  try { root = (JSON.parse(answer?.status === 200 ? answer.body : "") as { root_certificate?: unknown } | null)?.root_certificate; } catch { return undefined; }
  return typeof root === "string" && root.includes("BEGIN CERTIFICATE") ? root : undefined;
}

/** Where Caddy keeps the root certificate of the authority it creates for this user; its private key lies beside it, for the user only. */
export function caddyRootCertificatePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || homedir();
  const data = env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, "caddy")
    : platform === "darwin" ? path.join(home, "Library", "Application Support", "Caddy") : path.join(home, ".local", "share", "caddy");
  return path.join(data, "pki", "authorities", "local", "root.crt");
}

/**
 * The root certificate that only the running proxy's own certificates lead to, or undefined. An admin port answers and
 * obeys every user of the machine, so with one the certificate comes from this user's files instead.
 */
export async function trustedProxyRoot(endpoint: ProxyAdminEndpoint, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return endpoint.adminSocket !== undefined ? await readProxyRootCertificate(endpoint) : await readFile(caddyRootCertificatePath(env), "utf8").catch(() => undefined);
}

/** Whether no process accepts connections on a socket file. A file its process left behind counts as free: Caddy replaces it. */
export async function socketFileFree(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ path: socketPath });
    const finish = (free: boolean) => { socket.destroy(); resolve(free); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" || error.code === "ECONNREFUSED"));
  });
}
