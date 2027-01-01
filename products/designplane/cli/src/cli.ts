#!/usr/bin/env node
import { main } from "./program.js";

// Run by the designplane package's command through npm, which starts a command in the package's own folder, not the
// folder it was run from. Back to that folder, so a relative or omitted --project means what the user typed.
const launcherCwd = process.env.DESIGNPLANE_LAUNCHER_CWD;
delete process.env.DESIGNPLANE_LAUNCHER_CWD;
if (launcherCwd) {
  try {
    process.chdir(launcherCwd);
  } catch {
    // Gone since: stay where npm started the command.
  }
}

process.exitCode = await main(process.argv.slice(2));
