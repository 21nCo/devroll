import { serializedWorker } from "../../storage/src/assets/worker-runner.js";

/**
 * Hands library images to a worker thread, because large images take a while and the editor's other extensions share
 * this one. One job at a time, so a chapter full of screenshots is not read or decoded all at once. Answers null when a
 * job has no result: an image is gone or damaged, or a pair is too large together.
 */
export function screenshotWorker<Job extends object, Result>(workerPath: string): (job: Job) => Promise<Result | null> {
  const run = serializedWorker<Job, Result>(workerPath);
  return (job) => run(() => job).catch(() => null);
}
