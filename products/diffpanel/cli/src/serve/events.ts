import { once } from "node:events";
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReviewStore } from "@diffpanel/storage/reviews";

const POLL_MS = 200;
const HEARTBEAT_MS = 15_000;

export async function streamReviewEvents(
  response: ServerResponse, headers: OutgoingHttpHeaders, store: ReviewStore,
  reviewId: string, cursor: number, shutdown: AbortSignal,
): Promise<void> {
  if (response.destroyed) return;
  const disconnect = new AbortController();
  const onClose = () => disconnect.abort();
  response.once("close", onClose);
  const signal = AbortSignal.any([disconnect.signal, shutdown]);
  try {
    response.writeHead(200, {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.flushHeaders();
    let lastWrite = Date.now();
    while (!signal.aborted) {
      const events = await store.listEvents(reviewId, cursor);
      for (const event of events) {
        if (signal.aborted) break;
        const ready = response.write(`id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`);
        cursor = event.sequence;
        lastWrite = Date.now();
        if (!ready) await once(response, "drain", { signal });
      }
      if (events.length) continue;
      if (!signal.aborted && Date.now() - lastWrite >= HEARTBEAT_MS) {
        if (!response.write(": keep-alive\n\n")) await once(response, "drain", { signal });
        lastWrite = Date.now();
      }
      await sleep(POLL_MS, undefined, { signal });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ABORT_ERR" || !signal.aborted) throw error;
  } finally {
    response.off("close", onClose);
    if (!response.destroyed) response.end();
  }
}
