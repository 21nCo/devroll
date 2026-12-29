import { randomBytes } from "node:crypto";
import { link, lstat, readdir, readlink, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { syncDirectory, writeNewFile as writeFileExclusive } from "@devroll/local-daemon";
import { compareText } from "../compare-text.js";
import { errnoCode, IterbarStoreError } from "./errors.js";

export { syncDirectory };

export function writeNewFile(path: string, data: string | Uint8Array, mode = process.platform === "win32" ? 0o644 : 0o600): Promise<void> {
  return writeFileExclusive(path, data, mode);
}

/** The run log's file in `.iterbar/`. */
export const CONTROL_RUNS_FILE = "control-runs.jsonl";

let temporaryCounter = 0;

/** A fresh file name in `.iterbar/tmp/`, unique across processes. */
export function temporaryPath(tmpDirectory: string, label: string): string {
  temporaryCounter += 1;
  return join(tmpDirectory, `${label}-${process.pid}-${temporaryCounter}-${randomBytes(6).toString("hex")}.tmp`);
}

/** Whether `path` is a symbolic link (or a Windows junction); `false` when it does not exist. */
export async function isLinked(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * Throws `corrupt_store` when one of `paths` is a symbolic link (or a Windows junction): a project can ship one inside
 * its `.iterbar/`, and writing or cleaning up through it would reach files outside the project. A path that does not
 * exist passes.
 */
export async function assertNotLinked(...paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    if (await isLinked(path)) {
      throw new IterbarStoreError("corrupt_store", `${path} is a symbolic link, which Iterbar does not follow; remove it`);
    }
  }
}

/** Refuses a path whose bytes would change when used in a string-based containment check. */
function pathText(bytes: Buffer): string | undefined {
  const path = bytes.toString("utf8");
  return bytes.equals(Buffer.from(path, "utf8")) ? path : undefined;
}

/** Resolves a missing leaf at the end of a link chain through its real parent. */
async function missingLinkTarget(path: string): Promise<string | undefined> {
  let parent = pathText(await realpath(dirname(path), { encoding: "buffer" }));
  if (parent === undefined) return;
  let current = join(parent, basename(path));
  const seen = new Set<string>();
  while (await isLinked(current)) {
    if (seen.has(current)) return;
    seen.add(current);
    const link = pathText(await readlink(current, { encoding: "buffer" }));
    if (link === undefined) return;
    const name = basename(link);
    if (!name || !link.endsWith(name)) return; // A trailing separator requires a directory.
    // Leave '..' to realpath, which resolves it after following any preceding directory links.
    const target = isAbsolute(link) ? link : `${parent}${sep}${link}`;
    parent = pathText(await realpath(dirname(target), { encoding: "buffer" }));
    if (parent === undefined) return;
    current = join(parent, name);
  }
  return current;
}

/** Throws `corrupt_store` for a link that does not lead strictly inside the project. */
export async function assertLinkedInside(
  projectRoot: string,
  path: string,
  { allowMissingTarget = false } = {},
): Promise<void> {
  if (!(await isLinked(path))) return;
  const root = pathText(await realpath(projectRoot, { encoding: "buffer" }));
  let resolved: string | undefined;
  let cause: unknown;
  try {
    resolved = await realpath(path, { encoding: "buffer" }).then(pathText, (error: unknown) => {
      if (allowMissingTarget && errnoCode(error) === "ENOENT") return missingLinkTarget(path);
      throw error;
    });
  } catch (error) {
    if (errnoCode(error) !== "ENOENT" && errnoCode(error) !== "ELOOP") throw error;
    cause = error;
  }
  if (root !== undefined && resolved !== undefined && resolved !== root) {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    // Windows can have case-sensitive siblings despite path.relative folding their names.
    if (resolved.startsWith(prefix)) return;
  }
  throw new IterbarStoreError("corrupt_store", `${path} is a symbolic link that does not lead inside the project; remove it`, { cause });
}

/** Every file under `directory`, as paths relative to it, sorted by code unit. */
export async function listFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) files.push(relative(directory, join(entry.parentPath, entry.name)));
  }
  return files.sort(compareText);
}

/** Removes a file, ignoring one that is already gone. */
export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

/**
 * Atomically replaces `target` on disk without syncing its parent directory yet: writes a temporary file in
 * `tmpDirectory` (same file system as `.iterbar/`), flushes it, then renames it into place. Readers see the old or
 * the new contents, never a partial file. Callers must sync `dirname(target)` before confirming the write.
 */
export async function replaceFileAtomic(tmpDirectory: string, target: string, data: string | Uint8Array): Promise<void> {
  const temporary = temporaryPath(tmpDirectory, "write");
  await writeNewFile(temporary, data);
  try {
    await rename(temporary, target);
  } catch (error) {
    await removeFile(temporary);
    throw error;
  }
}

/**
 * Atomically replaces `target`: writes a temporary file in `tmpDirectory` (same file system as `.iterbar/`),
 * flushes it, then renames it into place and syncs its parent directory. Readers see the old or the new contents,
 * never a partial file.
 */
export async function writeFileAtomic(tmpDirectory: string, target: string, data: string | Uint8Array): Promise<void> {
  await replaceFileAtomic(tmpDirectory, target, data);
  await syncDirectory(dirname(target));
}

/**
 * Atomically creates `target` only if it does not exist: the complete file is hard-linked into place, so
 * readers never see it partially written. Returns `false` when `target` already exists. A temporary name that
 * is already taken throws `EEXIST` instead: it says nothing about `target`.
 */
export async function createFileAtomic(tmpDirectory: string, target: string, data: string | Uint8Array): Promise<boolean> {
  const temporary = temporaryPath(tmpDirectory, "create");
  await writeNewFile(temporary, data);
  try {
    await link(temporary, target);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return false;
    throw error;
  } finally {
    await removeFile(temporary);
  }
  await syncDirectory(dirname(target));
  return true;
}

/** Errors Windows gives a rename while another process (a virus scanner, the search indexer) briefly holds a file open. */
const WINDOWS_BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface RenameDirectoryOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly wait?: (ms: number) => Promise<void>;
}

/**
 * Renames the directory `from` to `to`, which must not exist: a target that exists fails with `EEXIST`, checked before
 * each try (Windows' rename replaces a file there, and POSIX `rename` an empty folder). On Windows, where a rename fails
 * while anything inside is briefly held open, it is tried again for about a second.
 */
export async function renameDirectory(from: string, to: string, options: RenameDirectoryOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const move = options.rename ?? rename;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // Only a target that is not there is free; a check that fails proves nothing, so the rename does not go ahead.
  const occupied = () => lstat(to).then(() => true, (error: unknown) => {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  });
  const taken = (cause?: unknown) => Object.assign(new Error(`EEXIST: ${to} already exists`), { code: "EEXIST", cause });
  for (let attempt = 1; ; attempt += 1) {
    if (await occupied()) throw taken();
    try {
      await move(from, to);
      return;
    } catch (error) {
      if (platform !== "win32" || !WINDOWS_BUSY.has(errnoCode(error) ?? "")) throw error;
      if (await occupied()) throw taken(error);
      if (attempt >= 10) throw error;
      await wait(attempt * 20);
    }
  }
}
