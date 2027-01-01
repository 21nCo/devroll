import { chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { lockFile } from "@devroll/local-daemon/file-lock";
import { writeFileAtomic } from "./paths.js";

const LOCK_WAIT_MS = 5000;

async function prepareDirectory(file: string): Promise<void> {
  const directory = dirname(file);
  const made = await mkdir(directory, { recursive: true, mode: 0o700 });
  // Only a folder made here is narrowed: one that was there already is the owner's to arrange.
  if (made !== undefined) await chmod(directory, 0o700);
}

/**
 * Runs `change` while this process holds `<file>.lock`, so processes that start at the same moment do not lose each
 * other's entries. The lock is the one the agent homes file has: a lock whose process is gone is taken over, one
 * whose process runs is waited for and never removed for its age, and only this process's own lock is released.
 */
async function locked<T>(file: string, name: string, change: () => Promise<T>): Promise<T> {
  await prepareDirectory(file);
  const release = await lockFile(file, {
    waitMs: LOCK_WAIT_MS,
    busy: (lock) => new Error(`The ${name} is locked by another process (${lock}).`),
  });
  try {
    return await change();
  } finally {
    // A lock that could not be removed is this process's still, and its next change takes it over.
    await release().catch(() => undefined);
  }
}

const tails = new Map<string, Promise<unknown>>();

/**
 * One change at a time to a list in the user's own folder: per file in this process, and across processes through the
 * lock. `name` says in a message which list is locked.
 */
export function changeRegistry<T>(file: string, name: string, change: () => Promise<T>): Promise<T> {
  const run = () => locked(file, name, change);
  const result = (tails.get(file) ?? Promise.resolve()).then(run, run);
  const tail = result.catch(() => undefined);
  tails.set(file, tail);
  void tail.then(() => {
    if (tails.get(file) === tail) tails.delete(file);
  });
  return result;
}

/** Writes a list so that only the user can read it. */
export async function writeRegistry(file: string, content: unknown, maxBytes?: number): Promise<void> {
  const data = `${JSON.stringify(content, null, 2)}\n`;
  if (maxBytes !== undefined && Buffer.byteLength(data) > maxBytes) {
    throw new Error(`The registry is larger than ${maxBytes / 1024 / 1024} MB.`);
  }
  await writeFileAtomic(file, data, { mode: 0o600 });
}
