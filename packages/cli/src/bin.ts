#!/usr/bin/env node
import { run, restoreLauncherContext } from "./index.js";

const argv = process.argv.slice(2);
const controller = new AbortController();
const abort = () => controller.abort();
try {
  restoreLauncherContext();
  if (argv[0] === "mcp") {
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
  }
  process.exitCode = await run(argv, argv[0] === "mcp" ? { signal: controller.signal } : undefined);
} catch (error) {
  process.stderr.write(`devroll: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
}

if (argv[0] === "probe") {
  await Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise<void>((resolve) => { stream.write("", () => resolve()); }),
  ));
  process.exit(process.exitCode ?? 1);
}
