import { Worker } from "node:worker_threads";
import type { ScreenshotDiff } from "./screenshot-diff.js";

/**
 * Compares two image files in a worker thread, because large images take seconds and the editor's other extensions
 * share this one. One pair at a time, so a chapter full of screenshots does not decode them all at once. Answers null
 * when a pair has no comparison: too large together, damaged, or gone.
 */
export function screenshotComparer(workerPath: string): (before: string, after: string) => Promise<ScreenshotDiff | null> {
  let last: Promise<unknown> = Promise.resolve();
  return (before, after) => {
    const result = last.then(() => runWorker(workerPath, before, after));
    last = result;
    return result;
  };
}

function runWorker(workerPath: string, before: string, after: string): Promise<ScreenshotDiff | null> {
  return new Promise((resolve) => {
    const worker = new Worker(workerPath, { workerData: { before, after } });
    worker.once("message", resolve);
    worker.once("error", () => resolve(null));
    worker.once("exit", () => resolve(null));
  });
}
