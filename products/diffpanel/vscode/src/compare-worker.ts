import { parentPort, workerData } from "node:worker_threads";
import { compareFiles } from "./screenshot-diff.js";

const { before, after } = workerData as { before: string; after: string };
const diff = compareFiles(before, after);
parentPort!.postMessage(diff, [diff.mask]);
