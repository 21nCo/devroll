import { Worker } from "node:worker_threads";

/**
 * Hands library images to a worker thread, because large images take a while and the editor's other extensions share
 * this one. One job at a time, so a chapter full of screenshots is not read or decoded all at once. Answers null when a
 * job has no result: an image is gone or damaged, or a pair is too large together.
 */
export function screenshotWorker<Job extends object, Result>(workerPath: string): (job: Job) => Promise<Result | null> {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const result = last.then(() => runWorker<Result>(workerPath, job)).catch(() => null);
    last = result;
    return result;
  };
}

function runWorker<Result>(workerPath: string, job: object): Promise<Result | null> {
  return new Promise((resolve) => {
    const worker = new Worker(workerPath, { workerData: job });
    worker.once("message", resolve);
    worker.once("error", () => resolve(null));
    worker.once("exit", () => resolve(null));
  });
}
