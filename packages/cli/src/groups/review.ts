import type { CommandGroup } from "../contracts.js";

export const group: CommandGroup = {
  name: "review",
  async run(argv, context) {
    const { runReviewCli } = await import("@devroll/review/cli");
    return runReviewCli(argv, {
      cwd: context.cwd,
      env: context.env,
      stdout: (text) => { context.stdout.write(text); },
      stderr: (text) => { context.stderr.write(text); },
      signal: context.signal,
    });
  },
  async mountTools(context) {
    return (await import("../tools/review.js")).mountTools(context);
  },
};
