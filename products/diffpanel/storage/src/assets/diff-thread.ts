import { changedAreas, decodeImage, diffImages, type DiffArea, type DiffResult } from "./diff.js";
import { AssetError, type AssetErrorCode, type AssetLimit } from "./errors.js";
import type { AssetType } from "./format.js";
import { serializedWorker } from "./worker-runner.js";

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
export const compareImages = (prepare: () => Promise<{ before: ImageFile; after: ImageFile }>) => inWorker(prepare) as Promise<DiffResult>;

/** The boxes around the changed pixels of a mask, found outside this thread. */
export const findChangedAreas = (maskPng: Uint8Array) => inWorker(() => ({ maskPng })) as Promise<DiffArea[]>;

// Bundled into a file of dist/, beside the assets/ folder that holds the worker.
const run = serializedWorker<DiffJob, DiffAnswer>(new URL("./assets/diff-worker.js", import.meta.url));

async function inWorker(prepare: () => DiffJob | Promise<DiffJob>): Promise<DiffResult | DiffArea[]> {
  // The package's own tests run from the TypeScript sources, which a worker cannot load.
  if (import.meta.url.endsWith(".ts")) return runDiffJob(await prepare());
  const answer = await run(prepare);
  if ("error" in answer) throw new AssetError(answer.error.code, answer.error.message, answer.error.limit);
  return answer.result;
}
