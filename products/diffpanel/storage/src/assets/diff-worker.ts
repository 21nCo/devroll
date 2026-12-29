import { parentPort, workerData } from "node:worker_threads";
import { runDiffJob, type DiffAnswer, type DiffJob } from "./diff-thread.js";
import { AssetError } from "./errors.js";

// Runs one job of diff-thread.ts. The build puts it in dist/assets/diff-worker.js.
const answer = (message: DiffAnswer) => parentPort!.postMessage(message);
try {
  answer({ result: runDiffJob(workerData as DiffJob) });
} catch (error) {
  if (!(error instanceof AssetError)) throw error;
  answer({ error: { code: error.code, message: error.message, limit: error.limit } });
}
