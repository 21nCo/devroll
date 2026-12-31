import { X509Certificate } from "node:crypto";
import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { systemProgram } from "../config/system-programs.js";
import { caddyRootCertificatePath, connectionRefused, defaultProxySettings, parseProxyOwner, proxyAdminAddress, proxyOwnerStatus, readProxyConfig, readProxyRootCertificate, type ProxyAdminEndpoint, type ProxyOwner } from "../ports/index.js";
import { ipv6LoopbackAvailable } from "./domains.js";

/** Starts DevFn's Caddy again with this version's settings; the shortest way from an older version's TCP admin port to the socket file. */
export const PROXY_RESTART_COMMAND = "npx devroll dev proxy restart";

/** "owner": the running Caddy takes settings only through a socket file of this user. "open": anything else, also what cannot be proved. */
export type SettingsAccess = "owner" | "open";

const SETTINGS_FILES = ["proxy-owner.json", "proxy-routes.json", "Caddyfile"];
/** Read as settings too whenever they exist. */
const OPTIONAL_SETTINGS_FILES = ["proxy-routes.pending.json", "domains.json"];
const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const MAX_LINKS = 40;
const execFileAsync = promisify(execFile);
const uid = (): number | undefined => process.getuid?.();
const permissions = (stats: Stats): string => (stats.mode & 0o7777).toString(8).padStart(4, "0");

/**
 * Create the socket file's folder, or bring an existing one of this user to mode 0700 without access list entries (macOS).
 * Refused are another user's folder, a link, a folder outside the state directory that somebody else could replace, and
 * anything at the socket's path that is not a socket, because Caddy removes what it finds there.
 */
export async function prepareSocketFolder(socketPath: string, stateDir: string): Promise<void> {
  const folder = path.dirname(socketPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stats = await lstat(folder);
  if (!stats.isDirectory() || stats.uid !== uid()) throw new Error(`${folder} is not a folder of this user.${path.dirname(folder) === path.resolve(stateDir) ? "" : " Set TMPDIR to a folder of your own."}`);
  if ((stats.mode & 0o7777) !== 0o700) await chmod(folder, 0o700);
  // The mode does not show entries inherited from a parent folder, and the socket file would inherit them too.
  if (process.platform === "darwin") await execFileAsync(systemProgram("chmod"), ["-N", folder], { timeout: 5_000 });
  // A subfolder of the state directory stands and falls with the state directory, which settingsAccess looks at.
  if (path.dirname(folder) !== path.resolve(stateDir)) {
    const replaceable = await replaceableThrough(folder);
    if (replaceable) throw new Error(`${replaceable}, so another user could replace ${folder}. Set TMPDIR to a folder of your own.`);
  }
  const entry = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (entry && !entry.isSocket()) throw new Error(`${socketPath} exists and is not a socket.`);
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

/** Every folder and link the system passes through to reach this absolute path, the path itself included. */
async function passedThrough(target: string): Promise<Array<{ name: string; stats: Stats }>> {
  const root = path.parse(target).root;
  const split = (value: string): string[] => value.split(path.sep).filter((part) => part !== "" && part !== ".");
  const passed = [{ name: root, stats: await lstat(root) }];
  const left = split(target);
  let current = root;
  for (let links = 0; left.length;) {
    const part = left.shift()!;
    if (part === "..") { current = path.dirname(current); continue; }
    const name = path.join(current, part);
    const stats = await lstat(name);
    passed.push({ name, stats });
    if (!stats.isSymbolicLink()) { current = name; continue; }
    if ((links += 1) > MAX_LINKS) throw new Error(`${target} has too many links`);
    const destination = await readlink(name);
    if (path.isAbsolute(destination)) current = root;
    left.unshift(...split(destination));
  }
  return passed;
}

/** What on this path another user than this one or root could replace, or undefined. */
async function replaceableThrough(folder: string): Promise<string | undefined> {
  const passed = await passedThrough(folder);
  for (const { name, stats } of passed) {
    if (stats.uid !== 0 && stats.uid !== uid()) return `${name} belongs to another user`;
    // A link has no permissions of its own. In a sticky folder only the owner of an entry can replace it.
    if (!stats.isSymbolicLink() && (stats.mode & GROUP_OR_OTHER_WRITE) && !(stats.mode & STICKY)) return `${name} has mode ${permissions(stats)}`;
  }
  return await withoutOwners(passed.map(({ stats }) => stats)) ?? await accessListEntry(passed.map(({ name }) => name), CHANGING_RIGHTS);
}

/** macOS: a volume that ignores ownership shows every file as the asking user's own, so neither owner nor mode says anything there. */
async function withoutOwners(entries: readonly Stats[]): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const { stdout } = await execFileAsync(systemProgram("mount"), [], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 });
  if (!stdout.includes(" on / (")) throw new Error("The mounted volumes could not be listed");
  for (const mounted of volumesWithoutOwners(stdout)) {
    const { dev } = await lstat(mounted);
    if (entries.some((entry) => entry.dev === dev)) return `The volume ${mounted} ignores ownership`;
  }
  return undefined;
}

/** The mount points that `mount` lists with the option `noowners`. */
export function volumesWithoutOwners(output: string): string[] {
  return output.split("\n").flatMap((line) => {
    const match = /^.*? on (\/.*) \(([^()]*)\)$/.exec(line);
    return match && match[2]!.split(", ").includes("noowners") ? [match[1]!] : [];
  });
}

/** Why this file is not only this user's to change, or undefined. */
async function fileChangeable(file: string): Promise<string | undefined> {
  const stats = await lstat(file);
  if (!stats.isFile() || stats.uid !== uid() || (stats.mode & GROUP_OR_OTHER_WRITE)) return `${file} can be written by another user`;
  return await accessListEntry([file], CHANGING_RIGHTS);
}

/**
 * Whether other users can read none of the private keys a certificate of this authority can belong to: `root.key` and
 * `intermediate.key` of the authority, and `certificates/local/<name>/<name>.key` of every name it signed. The folders
 * count as well, because a new key inherits their access list entries.
 */
async function privateKeysClosed(authority: string): Promise<boolean> {
  const data = path.dirname(path.dirname(path.dirname(authority)));
  const folders = [data, path.dirname(path.dirname(authority)), path.dirname(authority), authority];
  const keys = ["root.key", "intermediate.key"].map((name) => path.join(authority, name));
  // Caddy makes these folders with the first certificate.
  const certificates = path.join(data, "certificates");
  for (const folder of [certificates, path.join(certificates, "local")]) {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (!entries) break;
    folders.push(folder);
    if (folder === certificates) continue;
    for (const entry of entries.filter((item) => !item.isFile())) {
      const name = path.join(folder, entry.name);
      folders.push(name);
      for (const file of await readdir(name)) if (file.endsWith(".key")) keys.push(path.join(name, file));
    }
  }
  for (const [names, folder] of [[folders, true], [keys, false]] as const) {
    for (const stats of await Promise.all(names.map(async (name) => await lstat(name)))) {
      if (!(folder ? stats.isDirectory() : stats.isFile()) || stats.uid !== uid() || (stats.mode & GROUP_OR_OTHER)) return false;
    }
  }
  const all = [...folders, ...keys];
  for (let index = 0; index < all.length; index += 500) if (await accessListEntry(all.slice(index, index + 500), new Set([...CHANGING_RIGHTS, ...READING_RIGHTS]))) return false;
  return true;
}

/** Why this socket file, its folder or the way to it is not only this user's, or undefined. */
async function socketChangeable(socket: string): Promise<string | undefined> {
  const folder = path.dirname(socket);
  const [fileStats, folderStats] = await Promise.all([lstat(socket), lstat(folder)]);
  for (const [stats, name, kind] of [[fileStats, socket, fileStats.isSocket()], [folderStats, folder, folderStats.isDirectory()]] as const) {
    if (!kind || stats.uid !== uid()) return `${name} is not this user's`;
    if (stats.mode & GROUP_OR_OTHER) return `${name} has mode ${permissions(stats)}`;
  }
  return await replaceableThrough(folder) ?? await accessListEntry([socket], CHANGING_RIGHTS);
}

const sameCertificate = (one: string, other: string): boolean => new X509Certificate(one).fingerprint256 === new X509Certificate(other).fingerprint256;

/**
 * The root certificate the proxy's own certificates lead to, from the files Caddy keeps for this user. Undefined when it
 * cannot be read, its place is not only this user's to change, somebody else can read one of the private keys behind the
 * proxy's certificates, or a proxy with a socket file names another one.
 */
export async function trustedProxyRoot(endpoint: ProxyAdminEndpoint, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const file = caddyRootCertificatePath(env);
    const folder = path.dirname(file);
    if (await fileChangeable(file) ?? await replaceableThrough(folder)) return undefined;
    if (!await privateKeysClosed(folder)) return undefined;
    const root = await readFile(file, "utf8");
    if (endpoint.adminSocket !== undefined) {
      const live = await socketChangeable(endpoint.adminSocket) ? undefined : await readProxyRootCertificate(endpoint);
      if (live === undefined || !sameCertificate(live, root)) return undefined;
    }
    return root;
  } catch { return undefined; }
}

/**
 * Whether a Caddy started with this environment would, or could, use another certificate authority than the recorded
 * one. A record of an older version does not say where its authority is, so its running Caddy is asked, once; anything
 * but a certificate for an answer counts as another authority.
 */
export async function usesOtherAuthority(owner: ProxyOwner, env: NodeJS.ProcessEnv): Promise<boolean> {
  const file = caddyRootCertificatePath(env);
  if (owner.authority === file) return false;
  try {
    const current = owner.authority !== undefined ? await readFile(owner.authority, "utf8") : await readProxyRootCertificate(owner.ports ?? defaultProxySettings());
    return current === undefined || !sameCertificate(current, await readFile(file, "utf8"));
  } catch (error) {
    // Without a certificate at the recorded place no browser trusts one yet.
    const failure = error as NodeJS.ErrnoException;
    return !(failure.code === "ENOENT" && failure.path === owner.authority);
  }
}

const READING_RIGHTS = ["read", "list", "search", "execute"];
const CHANGING_RIGHTS = new Set(["write", "append", "add_file", "add_subdirectory", "delete", "delete_child", "writesecurity", "chown"]);

/** macOS: an access list entry that gives somebody else one of these rights to one of these files, which their mode does not show. */
async function accessListEntry(files: readonly string[], rights: ReadonlySet<string>): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined; // Linux shows the rights of such entries in the group's mode.
  const { stdout } = await execFileAsync(systemProgram("ls"), ["-lde", ...files], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 });
  const self = `user:${userInfo().username}`;
  let name = "";
  for (const line of stdout.split("\n")) {
    const entry = /^ \d+: (.+?)(?: inherited)? (allow|deny) (.*)$/.exec(line);
    if (!entry) { name = line.slice(Math.max(0, line.indexOf("/"))); continue; }
    if (entry[2] === "allow" && entry[1] !== self && entry[3]!.split(",").some((right) => rights.has(right))) return `${name} has an access list entry for ${entry[1]}`;
  }
  return undefined;
}

async function openReason(stateDir: string): Promise<string | undefined> {
  if (process.platform === "win32" || uid() === undefined) return "On Windows DevFn's Caddy takes its settings on a TCP port";
  const owner: ProxyOwner | undefined = await readFile(path.join(stateDir, "proxy-owner.json"), "utf8").then(parseProxyOwner, () => undefined);
  if (!owner || await proxyOwnerStatus(owner) !== "active") return "No running DevFn Caddy is recorded";
  const socket = owner.ports?.adminSocket;
  if (!owner.ports || socket === undefined) return "The running Caddy was started by an older DevFn version and takes its settings on a TCP port";
  const socketReason = await socketChangeable(socket);
  if (socketReason) return socketReason;
  // The routes are settings too: DevFn loads them from these files at every start and change.
  for (const name of [...SETTINGS_FILES, ...OPTIONAL_SETTINGS_FILES]) {
    const file = path.join(stateDir, name);
    const reason = await fileChangeable(file).catch(async (error: unknown) => {
      const missing = await lstat(file).then(() => false, (failure: NodeJS.ErrnoException) => failure.code === "ENOENT");
      if (missing && OPTIONAL_SETTINGS_FILES.includes(name)) return undefined;
      throw error;
    });
    if (reason) return reason;
  }
  // Caddy reads the copies of the registered domains' certificates at every start.
  const certificates = path.join(stateDir, "certificates");
  const copies = await readdir(certificates).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (copies) {
    const reason = await replaceableThrough(certificates);
    if (reason) return reason;
    for (const name of copies) {
      const changeable = await fileChangeable(path.join(certificates, name));
      if (changeable) return changeable;
    }
  }
  // A new file in the state directory can be a setting as well, so the sticky bit is not enough there.
  const state = await lstat(await realpath(stateDir));
  if (state.mode & GROUP_OR_OTHER_WRITE) return `${stateDir} has mode ${permissions(state)}`;
  const replaceable = await replaceableThrough(stateDir);
  if (replaceable) return replaceable;
  const admin = ((await readProxyConfig(owner.ports))?.config as { admin?: Record<string, unknown> } | null | undefined)?.admin;
  // DevFn sets nothing but the address; any other key, such as `remote` or `config`, can open a second way in.
  if (admin?.listen !== proxyAdminAddress(owner.ports) || Object.keys(admin).length !== 1) return "The running Caddy does not confirm that it takes settings only through its socket file";
  if (!await connectionRefused(owner.ports.adminPort) || (await ipv6LoopbackAvailable() && !await connectionRefused(owner.ports.adminPort, "::1"))) return `Something still answers on the admin port ${owner.ports.adminPort}`;
  return undefined;
}

/** Asks the running proxy, now, who can change its settings. `reason` says why the answer is "open". */
export async function proxySettingsAccess(stateDir: string): Promise<{ access: SettingsAccess; reason?: string }> {
  const reason = await openReason(path.resolve(stateDir)).catch((error: unknown) => `The check failed: ${error instanceof Error ? error.message : String(error)}`);
  return reason === undefined ? { access: "owner" } : { access: "open", reason };
}
