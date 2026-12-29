import { Worker } from "node:worker_threads";

/** Prepares and runs one image job at a time so queued jobs do not hold their source images in memory. */
export function serializedWorker<Job extends object, Result>(workerPath: string | URL): (prepare: () => Job | Promise<Job>) => Promise<Result> {
  let last: Promise<unknown> = Promise.resolve();
  return (prepare) => {
    const result = last.then(prepare).then((job) => new Promise<Result>((resolve, reject) => {
      // File workers cannot inherit an explicit input type. For other launches, let Node
      // inherit its arguments directly, since explicit worker arguments reject process flags.
      const hasInputType = process.execArgv.some((arg) => /^--input[-_]type(?:=|$)/.test(arg));
      const worker = new Worker(workerPath, {
        workerData: job,
        ...(hasInputType ? { execArgv: [] } : {}),
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Worker exited before replying (code ${code}).`)));
    }));
    last = result.catch(() => undefined);
    return result;
  };
}
