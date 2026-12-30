import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { connectionRefused, parseProxyOwner, proxyAdminAddress, proxyOwnerStatus, readProxyConfig, type ProxyOwner } from "../ports/index.js";

/** Starts DevFn's Caddy again with this version's settings; the shortest way from an older version's TCP admin port to the socket file. */
export const PROXY_RESTART_COMMAND = "npx devroll dev proxy restart";

/** "owner": the running Caddy takes settings only through a socket file of this user. "open": anything else, also what cannot be proved. */
export type SettingsAccess = "owner" | "open";

const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const uid = (): number | undefined => process.getuid?.();
const permissions = (stats: Stats): string => (stats.mode & 0o7777).toString(8).padStart(4, "0");

/** Create the socket file's folder, or bring an existing one of this user to mode 0700. Another user's folder, or a link, is refused. */
export async function prepareSocketFolder(socketPath: string): Promise<void> {
  const folder = path.dirname(socketPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stats = await lstat(folder);
  if (!stats.isDirectory() || stats.uid !== uid()) throw new Error(`${folder} is not a folder of this user.`);
  if ((stats.mode & 0o7777) !== 0o700) await chmod(folder, 0o700);
}

/** Caddy before 2.7 creates its socket file by the umask alone. */
export async function restrictSocketFile(socketPath: string): Promise<void> {
  const stats = await lstat(socketPath);
  if (stats.isSocket() && (stats.mode & GROUP_OR_OTHER)) await chmod(socketPath, 0o600);
}

/** Remove group and other write permission from the state directory. */
export async function restrictStateDirectory(stateDir: string): Promise<void> {
  const stats = await lstat(stateDir);
  if (stats.isDirectory() && stats.uid === uid() && (stats.mode & GROUP_OR_OTHER_WRITE)) await chmod(stateDir, stats.mode & 0o7777 & ~GROUP_OR_OTHER_WRITE);
}

/** The first folder on this path that is not only this user's or root's to change, or undefined. */
async function replaceableThrough(folder: string): Promise<string | undefined> {
  for (let current = await realpath(folder); ; current = path.dirname(current)) {
    const stats = await lstat(current);
    if (stats.uid !== 0 && stats.uid !== uid()) return `${current} belongs to another user`;
    if ((stats.mode & GROUP_OR_OTHER_WRITE) && !(stats.mode & STICKY)) return `${current} has mode ${permissions(stats)}`;
    if (current === path.dirname(current)) return undefined;
  }
}

async function openReason(stateDir: string): Promise<string | undefined> {
  if (process.platform === "win32" || uid() === undefined) return "On Windows DevFn's Caddy takes its settings on a TCP port";
  const owner: ProxyOwner | undefined = await readFile(path.join(stateDir, "proxy-owner.json"), "utf8").then(parseProxyOwner, () => undefined);
  if (!owner || await proxyOwnerStatus(owner) !== "active") return "No running DevFn Caddy is recorded";
  const socket = owner.ports?.adminSocket;
  if (!owner.ports || socket === undefined) return "The running Caddy was started by an older DevFn version and takes its settings on a TCP port";
  const [file, folder] = await Promise.all([lstat(socket), lstat(path.dirname(socket))]);
  for (const [stats, name, kind] of [[file, socket, file.isSocket()], [folder, path.dirname(socket), folder.isDirectory()]] as const) {
    if (!kind || stats.uid !== uid()) return `${name} is not this user's`;
    if (stats.mode & GROUP_OR_OTHER) return `${name} has mode ${permissions(stats)}`;
  }
  // The routes are settings too: DevFn loads them from these files at every start and change.
  for (const name of ["proxy-owner.json", "proxy-routes.json", "Caddyfile"]) {
    const stats = await lstat(path.join(stateDir, name));
    if (!stats.isFile() || stats.uid !== uid() || (stats.mode & GROUP_OR_OTHER_WRITE)) return `${path.join(stateDir, name)} can be written by another user`;
  }
  const replaceable = await replaceableThrough(path.dirname(socket)) ?? await replaceableThrough(stateDir);
  if (replaceable) return replaceable;
  const admin = (await readProxyConfig(owner.ports))?.config as { admin?: { listen?: unknown; remote?: unknown } } | null | undefined;
  if (admin?.admin?.listen !== proxyAdminAddress(owner.ports) || admin.admin.remote !== undefined) return "The running Caddy does not confirm that it takes settings only through its socket file";
  if (!await connectionRefused(owner.ports.adminPort)) return `Something still answers on the admin port ${owner.ports.adminPort}`;
  return undefined;
}

/** Asks the running proxy, now, who can change its settings. `reason` says why the answer is "open". */
export async function proxySettingsAccess(stateDir: string): Promise<{ access: SettingsAccess; reason?: string }> {
  const reason = await openReason(path.resolve(stateDir)).catch((error: unknown) => `The check failed: ${error instanceof Error ? error.message : String(error)}`);
  return reason === undefined ? { access: "owner" } : { access: "open", reason };
}
