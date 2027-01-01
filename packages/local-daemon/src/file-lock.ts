import { createHash, randomBytes } from "node:crypto";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";

/** Processes followed that each ended while taking the same stale lock over. */
const MAX_ABANDONED_CLAIMS = 16;
/** Marks the file a lock is written to before it is linked into place. */
const TEMPORARY_SUFFIX = ".tmp";

const hasCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | null)?.code === code;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The text of a file, or null when there is none. */
async function textOf(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Hard-links `source` as `target`, which only one of any number of processes can do; false when `target` is there. */
async function linkNew(source: string, target: string): Promise<boolean> {
  try {
    await link(source, target);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  }
}

const OWN_LOCKS = Symbol.for("devroll.local-daemon.file-locks");

/**
 * The tokens of the locks this process holds or is taking: a lock with its pid and another token is an earlier
 * process's. One set for the whole process, also when this module is loaded more than once (a product bundles it,
 * and so may a package the product bundles): a copy must not take another copy's lock for an earlier process's.
 */
const ownLocks: Set<string> = ((globalThis as { [OWN_LOCKS]?: Set<string> })[OWN_LOCKS] ??= new Set<string>());

/** The pid and token a lock or claim holds, or null for text that is not one. */
function readLock(text: string): { pid: number; token: string } | null {
  try {
    const lock = JSON.parse(text) as { pid?: unknown; token?: unknown } | null;
    const pid = lock?.pid;
    const token = lock?.token;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof token === "string" && token !== "" ? { pid, token } : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote a lock or a claim may still run. Only one that is gone leaves a stale file: a lock
 * is never judged by its age, which would let a second writer in beside a slow one. A lock is linked into place
 * whole, so one that cannot be read as a lock was not written here.
 */
function ownerRuns(text: string): boolean {
  const lock = readLock(text);
  if (!lock) return false;
  if (lock.pid === process.pid) return ownLocks.has(lock.token);
  try {
    process.kill(lock.pid, 0);
    return true;
  } catch (error) {
    // Any failure but "no such process" proves nothing, and the lock is left alone.
    return !hasCode(error, "ESRCH");
  }
}

/**
 * The claim on replacing one stale lock: named after the lock's text, which no other lock has, and after the text of
 * every claim on it whose process ended too. So each is a new file that exactly one process can make.
 * @internal
 */
export function lockClaimPath(lockPath: string, staleText: string, abandoned: readonly string[] = []): string {
  const hash = createHash("sha256");
  for (const part of [staleText, ...abandoned]) hash.update(`${Buffer.byteLength(part)}:${part}`);
  return `${lockPath}.${hash.digest("hex").slice(0, 32)}.claim`;
}

/**
 * Replaces the stale lock whose text is `stale` with `candidate`. The stale lock is never removed first, which would
 * let a process that judged it stale earlier remove the lock made after it. The processes that judged it stale
 * instead each try to make the claim on it; the one that does looks at the lock again and renames its own over it.
 * True when this process then holds the lock.
 */
async function takeOver(lockPath: string, candidate: string, stale: string): Promise<boolean> {
  const abandoned: string[] = [];
  let claim = lockClaimPath(lockPath, stale);
  while (!await linkNew(candidate, claim)) {
    const claimant = await textOf(claim);
    // Gone: its process finished or gave up. Running: it is replacing the lock now. Either way the lock is looked at again.
    if (claimant === null || ownerRuns(claimant) || abandoned.length >= MAX_ABANDONED_CLAIMS) return false;
    abandoned.push(claimant);
    claim = lockClaimPath(lockPath, stale, abandoned);
  }
  let replaced = false;
  try {
    if (await textOf(lockPath) !== stale) return false;
    await rename(candidate, lockPath);
    replaced = true;
    return true;
  } finally {
    await rm(claim, { force: true }).catch(() => undefined);
    // The claims of processes that ended go only now: while the stale lock was there they led the next one past them.
    for (let index = 0; replaced && index < abandoned.length; index += 1) {
      await rm(lockClaimPath(lockPath, stale, abandoned.slice(0, index)), { force: true }).catch(() => undefined);
    }
  }
}

export interface FileLockOptions {
  /** How long to wait for a lock that a running process holds. */
  readonly waitMs: number;
  /** The error for a lock that a running process still holds after the wait. It is given the lock file's path. */
  readonly busy: (lockPath: string) => Error;
}

/** Where the lock of `file` is: beside it, so both are on one file system. */
export const lockPathOf = (file: string): string => `${file}.lock`;

/**
 * Takes `<file>.lock` for this process and returns what releases it, so that processes which share the file and
 * nothing else change it in turn. The file's folder must be there. The lock is written whole beside the file and
 * hard-linked into place, which fails while another is there; a lock whose process is gone is taken over. Waits up
 * to `waitMs` for a running process's lock, then fails with the caller's `busy` error and changes nothing. The
 * release removes only this process's own lock, not one made after a person deleted it.
 */
export async function lockFile(file: string, options: FileLockOptions): Promise<() => Promise<void>> {
  const lock = lockPathOf(file);
  const token = randomBytes(12).toString("hex");
  const text = `${JSON.stringify({ pid: process.pid, token })}\n`;
  const candidate = `${lock}.${process.pid}.${token}${TEMPORARY_SUFFIX}`;
  // Before the lock can be seen, so that another caller in this process never takes it for an earlier process's.
  ownLocks.add(token);
  let held = false;
  try {
    await writeFile(candidate, text, { flag: "wx", mode: 0o600 });
    for (const deadline = Date.now() + options.waitMs; ;) {
      if (await linkNew(candidate, lock)) break;
      const found = await textOf(lock);
      if (found !== null && !ownerRuns(found) && await takeOver(lock, candidate, found)) break;
      if (Date.now() >= deadline) throw options.busy(lock);
      await pause(10 + Math.random() * 20);
    }
    held = true;
  } finally {
    await rm(candidate, { force: true }).catch(() => undefined);
    if (!held) ownLocks.delete(token);
  }
  return async () => {
    try {
      if (await textOf(lock) === text) await rm(lock, { force: true });
    } finally {
      ownLocks.delete(token);
    }
  };
}
