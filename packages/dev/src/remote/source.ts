import { execFile, spawnSync } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  describeWorkspaceFile, manifestDigest, validateWorkspacePath,
  type WorkspaceEntry, type WorkspaceFile,
} from "@runfn/core";
import { isCredentialKey } from "../config/credentials.js";
import { hostProgram } from "../config/host-programs.js";
import { readTunnelBindings } from "../proxy/tunnel/state.js";

export type RemoteSourceFile = WorkspaceFile & WorkspaceEntry;

export interface RemoteSourceManifest {
  files: ReadonlyMap<string, WorkspaceEntry>;
  digest: string;
}

export interface RemoteSource extends RemoteSourceManifest {
  files: ReadonlyMap<string, RemoteSourceFile>;
}

export interface RemoteSourceDelta {
  updates: WorkspaceFile[];
  deletes: string[];
  changedPaths: string[];
}

export type RemoteSourceGit = (
  root: string, args: readonly string[], signal?: AbortSignal, input?: string,
) => Promise<Uint8Array>;

export interface RemoteSourceOptions {
  /** DevFn's configured checkout-relative runtime directory. */
  runtimeDir?: string;
  stateDir?: string;
  incremental?: boolean;
  git?: RemoteSourceGit;
  signal?: AbortSignal;
}

// Match RunFn's initial workspace apply limits.
const MAX_TRANSFER_FILES = 10_000;
const MAX_TRANSFER_BYTES = 64n * 1024n * 1024n;
const EXCLUDED = new Set([
  ".git", "node_modules", ".iterbar", ".devfn", ".ssh", ".aws", ".gnupg", ".kube", ".docker",
  ".npmrc", ".netrc", "_netrc", ".pypirc", ".yarnrc", ".yarnrc.yml", ".git-credentials",
  ".gitconfig", ".gitmodules", ".htpasswd", ".htaccess", ".envrc", "runtime.env",
]);
const OUTPUT_DIRECTORIES = new Set([
  "dist", "build", "out", "target", "coverage", ".next", ".nuxt", ".output", ".svelte-kit",
  ".turbo", ".cache", ".vite", ".vercel", ".wrangler", ".artifacts", "test-results", "playwright-report",
]);

const SECRET_FORMS = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|npm_[A-Za-z0-9]{36})\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:aws[_-]?)?secret[_-]?access[_-]?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/i,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bxoxe[.-][A-Za-z0-9-]{16,}\b/,
  /\bxapp-\d+-[A-Z0-9]+-\d+-[A-Za-z0-9]{16,}\b/,
  /\bhooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{16,}\b/,
  /\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/,
];

function failed(reason: string): Error {
  return new Error(`Remote source ${reason}. Run devroll up to start locally.`);
}

export class SourceEdited extends Error {
  constructor(reason: string) { super(`Remote source ${reason}.`); }
}

function privateSourcePath(relative: string, runtimeDir?: string): boolean {
  const folded = relative.toLowerCase();
  if (runtimeDir !== undefined && (folded === runtimeDir || folded.startsWith(`${runtimeDir}/`))) return true;
  if (/(?:^|\/)(?:\.config\/gh\/hosts\.yml|\.devroll\/review\/(?:artifacts|output))(?:\/|$)/.test(folded)) return true;
  return folded.split("/").some((segment) => {
    if (EXCLUDED.has(segment) || segment.startsWith(".env") || segment.startsWith(".dev.vars") ||
      /^(?:id_(?:rsa|dsa|ecdsa(?:_sk)?|ed25519(?:_sk)?)(?:\..*)?|authorized_keys|known_hosts(?:\.old)?)$/.test(segment) ||
      /\.(?:key|pem|p12|pfx|ppk|jks|keystore)$/.test(segment)) return true;
    if (/^(?:\.?credentials?|\.?secrets?|\.dockerconfigjson)$/.test(segment)) return true;
    const config = /^(.+)\.(?:json|ya?ml|toml|ini|conf|cfg|properties|txt)$/.exec(segment);
    return config !== null && /(?:credential|secret|private[._-]?key|access[._-]?token|(?:^|[._-])token$)/.test(config[1]) &&
      isCredentialKey(config[1]);
  });
}

function outputPath(relative: string): boolean {
  return relative.toLowerCase().split("/").slice(0, -1).some((segment) => OUTPUT_DIRECTORIES.has(segment));
}

export function excludedRemoteSourcePath(relative: string, runtimeDir?: string): boolean {
  return privateSourcePath(relative, runtimeDir) || outputPath(relative);
}

function configuredRuntimePath(configured?: string) {
  if (configured === undefined) return undefined;
  if (path.isAbsolute(configured)) throw failed("runtime directory is outside the checkout");
  return validateWorkspacePath(configured.split("/").filter((part) => part !== "" && part !== ".").join("/")).toLowerCase();
}

/** Also validate a recovered payload before it can leave the checkout. */
export function assertRemoteSourceUpload(file: WorkspaceFile): void {
  const relative = validateWorkspacePath(file.path);
  if (excludedRemoteSourcePath(relative) || SECRET_FORMS.some((form) => form.test(relative))) {
    throw failed("contains a credential path");
  }
  const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
  const content = [bytes.toString("latin1")];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) content.push(bytes.toString("utf16le", 2));
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) content.push(new TextDecoder("utf-16be").decode(bytes));
  if (content.some((text) => SECRET_FORMS.some((form) => form.test(text)))) {
    throw failed("contains credential-like content");
  }
}

async function sourceGitProgram(root: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) {
    delete env[name];
  }
  return hostProgram("git", env, root).catch(() => { throw failed("could not be enumerated by Git"); });
}

async function checkoutGit(root: string): Promise<RemoteSourceGit> {
  const git = await sourceGitProgram(root);
  return (cwd, args, signal, input) => new Promise((resolve, reject) => {
    const child = execFile(git.file, ["-c", "core.fsmonitor=false", ...args], {
      cwd, env: git.env, encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 15_000, signal,
    }, (error, stdout) => {
      if (!error || args[0] === "check-ignore" && error.code === 1) resolve(stdout);
      else reject(failed("could not be enumerated by Git"));
    });
    child.stdin?.on("error", () => { /* The exit callback reports process failures. */ });
    child.stdin?.end(input);
  });
}

async function canonicalCredentialPath(file: string): Promise<string> {
  try { return await realpath(file); }
  catch (error) {
    const parent = path.dirname(file);
    const code = (error as NodeJS.ErrnoException).code;
    if (parent === file || (code !== "ENOENT" && code !== "ENOTDIR")) throw error;
    return path.join(await canonicalCredentialPath(parent), path.basename(file));
  }
}

async function registeredCredentialPaths(root: string, stateDir?: string) {
  const paths = new Set<string>();
  for (const binding of stateDir ? await readTunnelBindings(stateDir) : []) {
    if (binding.provider !== "cloudflare") continue;
    const file = binding.cloudflare.credentialsFile;
    for (const spelling of [path.resolve(file), await canonicalCredentialPath(file)]) {
      paths.add(path.relative(root, spelling).split(path.sep).join("/").toLowerCase());
    }
  }
  return paths;
}

export async function excludedRemoteReplayPaths(root: string, paths: readonly string[], options: RemoteSourceOptions = {}) {
  if (!paths.length) return [];
  const runtimeDir = configuredRuntimePath(options.runtimeDir);
  const credentials = await registeredCredentialPaths(root, options.stateDir);
  const git = await checkoutGit(root);
  const ignored = await git(root, ["check-ignore", "--no-index", "-z", "--stdin"], options.signal, `${paths.join("\0")}\0`);
  const excluded = new Set(splitGitPaths(ignored));
  return paths.filter((file) => credentials.has(file.toLowerCase()) || excludedRemoteSourcePath(file, runtimeDir) || excluded.has(file));
}

/** Classify events before allowing a pending source generation to publish. */
export async function remoteWatchFilter(root: string, configured?: string) {
  const runtimeDir = configuredRuntimePath(configured);
  const git = await sourceGitProgram(root);
  const cache = new Map<string, { ignored: boolean; until: number }>();
  return (filename: string) => {
    const file = filename.split(path.sep).join("/");
    if (file === ".git" || file === ".git/index" || file === ".git/info/exclude" || file === ".git/config" ||
        (path.posix.basename(file) === ".gitignore" && !privateSourcePath(file, runtimeDir))) {
      cache.clear();
      return true;
    }
    if (excludedRemoteSourcePath(file, runtimeDir)) return false;
    const now = Date.now();
    const known = cache.get(file);
    if (known && known.until > now) return !known.ignored;
    // Git's cached listing excludes ignored tracked paths too. Use the same
    // ignore rules without letting an asynchronous check delay invalidation.
    const result = spawnSync(git.file, ["check-ignore", "-q", "--no-index", "--", `./${file}`],
      { cwd: root, env: git.env, stdio: "ignore", timeout: 750 });
    const ignored = result.status === 0;
    if (result.status === 0 || result.status === 1) {
      if (cache.size >= 4096) cache.clear();
      cache.set(file, { ignored, until: now + 5_000 });
    }
    return !ignored;
  };
}

function splitGitPaths(stdout: Uint8Array): string[] {
  if (stdout.length === 0) return [];
  const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
  if (!decoded.endsWith("\0")) throw failed("has incomplete Git path data");
  const list = decoded.slice(0, -1).split("\0");
  if (list.includes("")) throw failed("has an empty Git path");
  return list;
}

const comparePaths = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

async function listFiles(
  root: string, git: RemoteSourceGit, runtimeDir: string | undefined, options: RemoteSourceOptions,
): Promise<string[]> {
  const { stateDir, signal } = options;
  const credentials = await registeredCredentialPaths(root, stateDir);
  const command = async (...flags: string[]) => {
    signal?.throwIfAborted();
    return splitGitPaths(await git(root, ["ls-files", ...flags, "-z", "--", "."], signal));
  };
  const tracked = await command("--cached");
  const untracked = await command("--others", "--exclude-standard");
  const visible = [...tracked, ...untracked];
  // Git's ordinary cached listing includes ignored tracked files.
  const ignored = new Set(await command("--cached", "--ignored", "--exclude-standard"));
  const listed = new Set(visible);
  for (const name of ignored) {
    if (!listed.has(name)) throw failed("has inconsistent Git ignore results");
  }
  const omitted = [...new Set(tracked)].filter((name) =>
    !ignored.has(name) && !credentials.has(name.toLowerCase()) && !privateSourcePath(name, runtimeDir) && outputPath(name)).sort(comparePaths);
  if (omitted.length) {
    const examples = omitted.slice(0, 10).map((file) => JSON.stringify(file)).join(", ");
    throw failed(`excludes ${omitted.length} tracked file(s) in output directories: ${examples}. Move required source out of those directories or ignore generated files in Git`);
  }
  const names = new Set<string>();
  for (const name of visible) {
    if (ignored.has(name) || credentials.has(name.toLowerCase())) continue;
    if (excludedRemoteSourcePath(name, runtimeDir)) continue;
    const relative = validateWorkspacePath(name);
    if (names.has(relative)) throw failed("has conflicting Git entries");
    names.add(relative);
  }
  return [...names].sort(comparePaths);
}

interface FileStamp {
  parents: BigIntStats[];
  file?: BigIntStats;
}

const sameNode = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;
const sameFile = (left: BigIntStats, right: BigIntStats) => sameNode(left, right) &&
  left.mode === right.mode && left.nlink === right.nlink && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

async function inspectPath(root: string, relative: string, names: Set<string>, directories: Set<string>): Promise<FileStamp> {
  const segments = relative.split("/");
  const parents: BigIntStats[] = [];
  let target = root;
  for (let i = 0; i <= segments.length; i += 1) {
    const entry = await lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (i > 0 && error.code === "ENOENT") return undefined;
      throw failed("could not be inspected");
    });
    if (!entry) return { parents };
    if (i === segments.length) {
      if (entry.isDirectory() && directories.has(relative)) return { parents };
      if (!entry.isFile() || entry.nlink !== 1n) throw failed("contains a link or a non-regular file");
      return { parents, file: entry };
    }
    if (i > 0 && entry.isFile() && names.has(segments.slice(0, i).join("/"))) return { parents };
    if (!entry.isDirectory()) throw failed("contains a link or a non-directory parent");
    parents.push(entry);
    target = path.join(target, segments[i]);
  }
  throw failed("has an invalid path");
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.parents.length === right.parents.length &&
    left.parents.every((item, index) => sameNode(item, right.parents[index])) &&
    (left.file && right.file ? sameFile(left.file, right.file) : left.file === right.file);
}

async function readFile(root: string, relative: string, stamp: FileStamp, signal?: AbortSignal):
Promise<RemoteSourceFile | undefined> {
  if (!stamp.file) return undefined; // An unstaged deletion stays in the index.
  const before = stamp.file;
  assertRemoteTransferLimit(1, before.size);
  const handle = await open(path.join(root, relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") throw new SourceEdited("changed while being opened");
      throw error;
    });
  try {
    if (!sameFile(before, await handle.stat({ bigint: true }))) throw new SourceEdited("changed while being opened");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new SourceEdited("changed while being read");
      offset += bytesRead;
    }
    if (!sameFile(before, await handle.stat({ bigint: true }))) throw new SourceEdited("changed while being read");
    const file = { path: relative, bytes, executable: (before.mode & 0o100n) !== 0n };
    assertRemoteSourceUpload(file);
    return { ...file, ...describeWorkspaceFile(file) };
  } finally {
    await handle.close();
  }
}

export function assertRemoteTransferLimit(fileCount: number, totalBytes: bigint): void {
  if (fileCount > MAX_TRANSFER_FILES) {
    throw failed(`has ${fileCount} files, exceeding the RunFn limit of ${MAX_TRANSFER_FILES} entries per transfer`);
  }
  if (totalBytes > MAX_TRANSFER_BYTES) {
    throw failed(`has ${totalBytes} bytes, exceeding the RunFn limit of ${MAX_TRANSFER_BYTES} bytes per transfer`);
  }
}

export async function readRemoteSource(root: string, options: RemoteSourceOptions = {}): Promise<RemoteSource> {
  const { signal } = options;
  signal?.throwIfAborted();
  const supplied = await lstat(path.resolve(root), { bigint: true }).catch(() => undefined);
  if (!supplied?.isDirectory()) throw failed("checkout is missing or is a link or non-directory");
  const checkout = await realpath(root).catch(() => { throw failed("checkout could not be resolved"); });
  const rootStamp = await lstat(checkout, { bigint: true }).catch(() => { throw failed("checkout could not be inspected"); });
  if (!rootStamp.isDirectory() || !sameNode(supplied, rootStamp)) throw failed("checkout changed during the scan");
  const runtimeDir = configuredRuntimePath(options.runtimeDir);
  const git = options.git ?? await checkoutGit(checkout);
  const names = await listFiles(checkout, git, runtimeDir, options);
  const nameSet = new Set(names);
  const directories = new Set<string>();
  for (const name of names) {
    for (let slash = name.lastIndexOf("/"); slash !== -1; slash = name.lastIndexOf("/", slash - 1)) {
      directories.add(name.slice(0, slash));
    }
  }
  const files = new Map<string, RemoteSourceFile>();
  const stamps = new Map<string, FileStamp>();
  let fileCount = 0;
  let totalBytes = 0n;
  for (const relative of names) {
    signal?.throwIfAborted();
    const stamp = await inspectPath(checkout, relative, nameSet, directories);
    stamps.set(relative, stamp);
    if (stamp.file) {
      fileCount++;
      totalBytes += stamp.file.size;
    }
  }
  if (!options.incremental) assertRemoteTransferLimit(fileCount, totalBytes);
  for (const [relative, stamp] of stamps) {
    signal?.throwIfAborted();
    const file = await readFile(checkout, relative, stamp, signal);
    if (file) files.set(relative, file);
  }
  const again = await listFiles(checkout, git, runtimeDir, options);
  if (again.length !== names.length || again.some((name, index) => name !== names[index])) {
    throw new SourceEdited("Git file selection changed during the scan");
  }
  for (const [relative, stamp] of stamps) {
    signal?.throwIfAborted();
    if (!sameStamp(stamp, await inspectPath(checkout, relative, nameSet, directories))) throw new SourceEdited("changed during the scan");
  }
  const currentRoot = await lstat(checkout, { bigint: true }).catch(() => undefined);
  const currentSupplied = await lstat(path.resolve(root), { bigint: true }).catch(() => undefined);
  if (!currentRoot?.isDirectory() || !sameNode(rootStamp, currentRoot) ||
    !currentSupplied?.isDirectory() || !sameNode(supplied, currentSupplied) ||
    await realpath(root).catch(() => undefined) !== checkout) throw failed("checkout changed during the scan");
  signal?.throwIfAborted();
  return { files, digest: manifestDigest([...files.values()]) };
}

export function compareRemoteSource(previous: RemoteSourceManifest, next: RemoteSource): RemoteSourceDelta {
  const updates: WorkspaceFile[] = [];
  const deletes: string[] = [];
  for (const [relative, current] of next.files) {
    const old = previous.files.get(relative);
    if (!old || old.digest !== current.digest || old.size !== current.size || old.executable !== current.executable) {
      updates.push({ path: relative, bytes: current.bytes, executable: current.executable });
    }
  }
  for (const relative of previous.files.keys()) {
    if (!next.files.has(relative)) deletes.push(relative);
  }
  updates.sort((left, right) => comparePaths(left.path, right.path));
  deletes.sort(comparePaths);
  return { updates, deletes, changedPaths: [...updates.map((item) => item.path), ...deletes].sort(comparePaths) };
}
