import { runProcessGroup as runGroup, type CommandRunner } from "@devroll/harness/kit";

import { launchableCommand } from "./executable.js";

export type { CommandResult, CommandRunner, CommandRunnerOptions } from "@devroll/harness/kit";

/** Run a command in its own process group. */
export const runProcessGroup: CommandRunner = async (command, args, options) =>
  await runGroup(await launchableCommand(command, options.env), args, options);
