#!/usr/bin/env node
import { run, restoreLauncherContext } from "./index.js";

const argv = process.argv.slice(2);
const ownsSignals = argv[0] === "mcp" || argv[0] === "probe";
const controller = new AbortController();
const abort = () => controller.abort();
let exitCode: number;
try {
  restoreLauncherContext();
  if (ownsSignals) {
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
  }
  exitCode = await run(argv, ownsSignals ? { signal: controller.signal } : undefined);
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
