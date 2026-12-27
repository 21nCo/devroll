import type { CommandGroup } from "../contracts.js";

export const group: CommandGroup = {
  name: "review",
  async run(argv, context) {
    const [command, ...args] = argv;
    if (command === undefined) {
      context.stderr.write("Usage: devroll review <command> or devroll review --base REF --head REF\n");
      return 1;
    }
    if (!["init", "help", "--help", "--version"].includes(command) || args.some(arg => /^--(?:gate|json)(?:=|$)/.test(arg))) {
      context.stderr.write(`${JSON.stringify({
        error: "REVIEWFN_UNAVAILABLE",
        message: "This Review invocation is not available yet. Use devroll review init or devroll review --help.",
      })}\n`);
      return 1;
    }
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
