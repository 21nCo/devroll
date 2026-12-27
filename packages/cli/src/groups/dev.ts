import type { CommandContext, CommandGroup } from "../contracts.js";

export async function runDev(argv: readonly string[], context: CommandContext, legacyHelp?: boolean): Promise<number> {
  const { runCli } = await import("@devroll/dev/cli");
  return runCli(argv, {
    cwd: context.cwd,
    env: context.env,
    stdout: context.stdout === process.stdout ? undefined : (text) => { context.stdout.write(text); },
    stderr: context.stderr === process.stderr ? undefined : (text) => { context.stderr.write(text); },
    signal: context.signal,
    legacyHelp,
  });
}

export const group: CommandGroup = {
  name: "dev",
  run: runDev,
  async mountTools(context) {
    return (await import("../tools/dev.js")).mountTools(context);
  },
};
