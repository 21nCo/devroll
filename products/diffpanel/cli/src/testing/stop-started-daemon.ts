import { setTimeout as sleep } from "node:timers/promises";
import { stopReviewDaemon } from "../serve/index.js";

const RETRY_MS = 25;

/**
 * Stops the daemon that a test started in `folder`, also when it is still starting and a first stop finds nothing.
 * Returns once the daemon has stopped or `serving`, the `serve` call, has ended. The caller awaits `serving` for its
 * result. Tests only.
 */
export async function stopStartedDaemon(folder: string, serving: Promise<unknown>, limitMs = 10_000): Promise<void> {
  let ended = false;
  const end = serving.then(() => { ended = true; }, () => { ended = true; });
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<"limit">((resolve) => { timer = setTimeout(resolve, limitMs, "limit"); });
  let cause: unknown;
  try {
    for (;;) {
      // A stop can fail while the daemon is still starting. The last failure explains why the limit was reached.
      const attempt = stopReviewDaemon(folder).catch((error: unknown) => { cause = error; return false; });
      const outcome = await Promise.race([attempt, limit]);
      if (outcome === true || ended) return;
      if (outcome === "limit" || await Promise.race([sleep(RETRY_MS), end, limit]) === "limit") {
        const detail = cause instanceof Error ? `: ${cause.message}` : ".";
        throw new Error(`The daemon in ${folder} did not stop within ${limitMs} ms${detail}`, { cause });
      }
      if (ended) return;
    }
  } finally {
    clearTimeout(timer);
  }
}
