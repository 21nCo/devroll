#!/usr/bin/env node
import { runAgents } from "./commands/agents.js";
import { runCheckCommand } from "./commands/check.js";
import { runDev } from "./commands/dev.js";
import { runInit } from "./commands/init.js";
import { runMcp } from "./mcp/command.js";

const USAGE = `Usage: iterbar <command> [options]

Commands:
  init  Set a project up for your coding agent: install the iterbar skill, register the MCP server
  dev   Start the local Iterbar daemon for a project
  mcp   Run the MCP server that lets a coding agent read and answer feedback
  check Fail while any Variants slot of the app still has more than one variant (for CI)
  agents List the agents the bar can run, with the adapters loaded from your adapters file

Run "iterbar <command> --help" for a command's options.
`;

async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  switch (command) {
    case "init":
      return runInit(rest);
    case "dev":
      return runDev(rest);
    case "mcp":
      return runMcp(rest);
    case "check":
      return runCheckCommand(rest);
    case "agents":
      return runAgents(rest);
    case "-h":
    case "--help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(command === undefined ? USAGE : `iterbar: unknown command ${JSON.stringify(command)}\n\n${USAGE}`);
      return 2;
  }
}

// Run by the iterbar package's command through npm: `npm exec` starts a command in an npm workspace package's own folder,
// not the folder it was run from. Back to that folder, so a relative or omitted --root means the same with and without
// a local copy of this CLI. Removed once read, so nothing this CLI starts inherits it.
const launcherCwd = process.env.ITERBAR_LAUNCHER_CWD;
delete process.env.ITERBAR_LAUNCHER_CWD;
if (launcherCwd) {
  try {
    process.chdir(launcherCwd);
  } catch {
    // Gone since: stay where npm started the command.
  }
}

process.exitCode = await main(process.argv.slice(2));
