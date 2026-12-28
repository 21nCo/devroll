#!/usr/bin/env node
import { restoreLauncherContext } from "./index.js";

try {
  restoreLauncherContext();
  process.stderr.write("devfn is deprecated. Use devroll instead. This alias will be removed in the next release.\n");
  const { runDev } = await import("./groups/dev.js");
  process.exitCode = await runDev(process.argv.slice(2), {
    cwd: process.cwd(), env: process.env, stdout: process.stdout, stderr: process.stderr,
  }, true);
} catch (error) {
  process.stderr.write(`devfn: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
