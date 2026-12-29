import { Worker } from "node:worker_threads";

/** Prepares and runs one image job at a time so queued jobs do not hold their source images in memory. */
export function serializedWorker<Job extends object, Result>(workerPath: string | URL): (prepare: () => Job | Promise<Job>) => Promise<Result> {
  let last: Promise<unknown> = Promise.resolve();
  return (prepare) => {
    const result = last.then(prepare).then((job) => new Promise<Result>((resolve, reject) => {
      // File workers cannot inherit the input type of eval or stdin.
      const execArgv = process.execArgv.filter((arg, index, args) =>
        !/^--input[-_]type(?:=|$)/.test(arg) && !/^--input[-_]type$/.test(args[index - 1] ?? ""));
      const worker = new Worker(workerPath, { workerData: job, execArgv });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Worker exited before replying (code ${code}).`)));
    }));
    last = result.catch(() => undefined);
    return result;
  };
}
