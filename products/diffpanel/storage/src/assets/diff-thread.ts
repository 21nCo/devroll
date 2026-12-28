import { Worker } from "node:worker_threads";
import { changedAreas, decodeImage, diffImages, type DiffArea, type DiffResult } from "./diff.js";
import { AssetError, type AssetErrorCode, type AssetLimit } from "./errors.js";
import type { AssetType } from "./format.js";

/** A stored image as its file holds it. */
export interface ImageFile {
  type: AssetType;
  bytes: Uint8Array;
}

export type DiffJob = { before: ImageFile; after: ImageFile } | { maskPng: Uint8Array };

/** What a worker answers. An AssetError loses its own fields between threads, so they are sent by name. */
export type DiffAnswer = { result: DiffResult | DiffArea[] } | { error: { code: AssetErrorCode; message: string; limit?: AssetLimit } };

export function runDiffJob(job: DiffJob): DiffResult | DiffArea[] {
  if ("maskPng" in job) return changedAreas(job.maskPng);
  return diffImages(decodeImage(job.before.type, job.before.bytes), decodeImage(job.after.type, job.after.bytes));
}

/** Compares two stored images outside this thread. A large pair takes around a second, and the daemon has to keep answering. */
export const compareImages = (before: ImageFile, after: ImageFile) => queued({ before, after }) as Promise<DiffResult>;

/** The boxes around the changed pixels of a mask, found outside this thread. */
export const findChangedAreas = (maskPng: Uint8Array) => queued({ maskPng }) as Promise<DiffArea[]>;

let last: Promise<unknown> = Promise.resolve();

/** One job at a time: a pair at the pixel limit takes a few hundred megabytes while it is compared. */
function queued(job: DiffJob): Promise<DiffResult | DiffArea[]> {
  const result = last.then(() => inWorker(job));
  last = result.catch(() => undefined);
  return result;
}

async function inWorker(job: DiffJob): Promise<DiffResult | DiffArea[]> {
  // The package's own tests run from the TypeScript sources, which a worker cannot load.
  if (import.meta.url.endsWith(".ts")) return runDiffJob(job);
  // Bundled into a file of dist/, beside the assets/ folder that holds the worker.
  const worker = new Worker(new URL("./assets/diff-worker.js", import.meta.url), { workerData: job });
  const answer = await new Promise<DiffAnswer>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`The image comparison stopped with exit code ${code}.`)));
  });
  if ("error" in answer) throw new AssetError(answer.error.code, answer.error.message, answer.error.limit);
  return answer.result;
}
