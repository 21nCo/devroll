import { runProcessGroup as runGroup, type CommandRunner } from "@devroll/harness/kit";

import { hostLaunch } from "./executable.js";

export type { CommandResult, CommandRunner, CommandRunnerOptions } from "@devroll/harness/kit";

/** Run a command in its own process group. */
export const runProcessGroup: CommandRunner = async (command, args, options) => {
  const host = await hostLaunch(command, options.env, options.cwd);
  return await runGroup(host.command, args, { ...options, env: host.env });
};
