import { once } from "node:events";
import { Worker } from "node:worker_threads";
import script from "virtual:encode-worker";
import type { Pixels } from "./encode";

/**
 * Resizes and encodes the images of one export in a thread of its own, so the daemon answers other requests meanwhile.
 * The thread starts with the first image, and closing it frees the encoder's memory. One image at a time.
 */
export class EncodeThread {
  #worker?: Worker;

  /** The image as a WebP data URI (`webpUri`). It takes the pixels over: they cannot be read here afterwards. */
  async webpUri({ data, ...image }: Pixels): Promise<string> {
    const worker = this.#worker ??= new Worker(script, { eval: true });
    // A view of a larger buffer is copied first, because a buffer is handed over whole.
    const own = data.byteLength === data.buffer.byteLength ? data : new Uint8Array(data);
    const answer = once(worker, "message");
    worker.postMessage({ ...image, data: own }, [own.buffer as ArrayBuffer]);
    const [{ uri, error }] = await answer as [{ uri?: string; error?: unknown }];
    if (uri === undefined) throw error;
    return uri;
  }

  async close(): Promise<void> {
    await this.#worker?.terminate();
  }
}
