import { setTimeout as sleep } from "node:timers/promises";
import { stopReviewDaemon } from "../serve/index.js";

const RETRY_MS = 25;

/**
 * Stops the daemon that a test started in `folder`, also when it is still starting and a first stop finds nothing.
 * Returns once the daemon has stopped or `serving`, the `serve` call, has ended. The caller awaits `serving` for its
 * result. Fails after `limitMs`, but keeps asking in the background until `serving` ends, so that a daemon that starts
 * even later does not stay. Tests only.
 */
export async function stopStartedDaemon(folder: string, serving: Promise<unknown>, limitMs = 10_000): Promise<void> {
  let ended = false;
  let cause: unknown;
  const end = serving.then(() => { ended = true; }, () => { ended = true; });
  const askUntilStopped = async () => {
    while (!ended) {
      // A stop can fail while the daemon is still starting. The last failure explains why the limit was reached.
      if (await stopReviewDaemon(folder).catch((error: unknown) => { cause = error; return false; })) return;
      await sleep(RETRY_MS, undefined, { ref: false });
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<"limit">((resolve) => { timer = setTimeout(resolve, limitMs, "limit"); });
  try {
    // The end of `serving` counts at once, also while a stop is still pending.
    if (await Promise.race([askUntilStopped(), end, limit]) !== "limit") return;
  } finally {
    clearTimeout(timer);
  }
  const detail = cause instanceof Error ? `: ${cause.message}` : ".";
  throw new Error(`The daemon in ${folder} did not stop within ${limitMs} ms${detail}`, { cause });
}
