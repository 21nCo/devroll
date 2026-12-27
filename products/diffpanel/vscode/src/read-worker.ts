import { parentPort, workerData } from "node:worker_threads";
import { readLibraryFile } from "./library-file.js";

const { path } = workerData as { path: string };
const bytes = new Uint8Array(readLibraryFile(path)).buffer;
parentPort!.postMessage(bytes, [bytes]);
