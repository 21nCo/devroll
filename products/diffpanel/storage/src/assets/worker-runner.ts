import { Worker } from "node:worker_threads";

/** Runs one image job at a time so several large images do not have to fit in memory together. */
export function serializedWorker<Job extends object, Result>(workerPath: string | URL): (job: Job) => Promise<Result> {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const result = last.then(() => new Promise<Result>((resolve, reject) => {
      const worker = new Worker(workerPath, { workerData: job });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Worker exited before replying (code ${code}).`)));
    }));
    last = result.catch(() => undefined);
    return result;
  };
}
