import { parentPort } from "node:worker_threads";
import { webpUri, type Pixels } from "./encode";

// Runs in its own thread (encode-thread.ts): answers each image with its WebP data URI. Built into one script by bundle.ts.
parentPort!.on("message", (pixels: Pixels) => {
  webpUri(pixels).then(
    (uri) => parentPort!.postMessage({ uri }),
    (error: unknown) => parentPort!.postMessage({ error }),
  );
});
