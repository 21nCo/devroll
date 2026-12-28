import type { CommandGroup } from "../contracts.js";

export const group: CommandGroup = {
  name: "probe",
  async run(argv, context) {
    const { executeCli } = await import("@devroll/probe/cli");
    return executeCli([...argv], {
      repoRoot: context.cwd,
      env: context.env,
      io: { stdout: context.stdout, stderr: context.stderr },
      signal: context.signal,
    });
  },
  async mountTools(context) {
    return (await import("../tools/probe.js")).mountTools(context);
  },
};
