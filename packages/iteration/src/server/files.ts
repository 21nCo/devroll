import { randomBytes } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { syncDirectory, writeNewFile } from "@devroll/local-daemon";

/** Marks a file that is being written; a reader of the folder skips these. */
export const TEMPORARY_SUFFIX = ".tmp";

/**
 * Replaces `target` in one step: the data is written and flushed beside it, then renamed into place, so a reader
 * sees the old or the new contents and never part of a file. Only the owner's account may read it, unless `mode` says else.
 */
export async function replaceFile(target: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const directory = dirname(target);
  const staged = join(directory, `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}${TEMPORARY_SUFFIX}`);
  await writeNewFile(staged, data, mode);
  try {
    await rename(staged, target);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
  await syncDirectory(directory);
}

/** The parsed JSON of a file, or `undefined` when there is no such file. Invalid JSON throws. */
export async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text) as unknown;
}

/** Runs operations one at a time per key; a failed one does not hold up the next. */
export class KeyedQueue {
  readonly #tails = new Map<string, Promise<void>>();

  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.#tails.get(key) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return result;
  }
}
