import type { CommandGroup } from "../contracts.js";

export const group: CommandGroup = {
  name: "dev",
  async run(argv, context) {
    const { runCli } = await import("@devroll/dev/cli");
    return runCli(argv, {
      cwd: context.cwd,
      env: context.env,
      stdout: (text) => { context.stdout.write(text); },
      stderr: (text) => { context.stderr.write(text); },
      signal: context.signal,
    });
  },
  async mountTools(context) {
    return (await import("../tools/dev.js")).mountTools(context);
  },
};
