#!/usr/bin/env node
import { run, restoreLauncherContext } from "./index.js";

const argv = process.argv.slice(2);
const isMcp = argv[0] === "mcp";
const controller = new AbortController();
const abort = () => controller.abort();
let exitCode: number;
try {
  restoreLauncherContext();
  if (isMcp) {
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
  }
  exitCode = await run(argv, isMcp ? { signal: controller.signal } : undefined);
} catch (error) {
  process.stderr.write(`devroll: ${error instanceof Error ? error.message : String(error)}\n`);
  exitCode = 1;
} finally {
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
}

if (argv[0] === "probe") {
  // A Probe session can leave open server pipes after its command has finished.
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(exitCode);
}
process.exitCode = exitCode;

function flush(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise(resolve => { stream.write("", () => resolve()); });
}
