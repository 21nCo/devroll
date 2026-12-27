import type { CommandGroup } from "../contracts.js";

export const group: CommandGroup = {
  name: "probe",
  async run(argv, context) {
    const args = argv.length ? [...argv] : ["help"];
    if ((args[0] === "session" && args[1] === "list") || args[0] === "events") {
      const message = "Probe session listing and event reads are not available yet.";
      if (args.includes("--json")) {
        context.stderr.write(`${JSON.stringify({
          ok: false,
          schemaVersion: "1.0",
          error: { code: "E_PROBE_UNAVAILABLE", message, retryable: false },
        })}\n`);
      } else {
        context.stderr.write(`E_PROBE_UNAVAILABLE: ${message}\n`);
      }
      return 1;
    }
    const { executeCli } = await import("@devroll/probe/cli");
    return executeCli(args, {
      repoRoot: context.cwd,
      io: { stdout: context.stdout, stderr: context.stderr },
    });
  },
  async mountTools(context) {
    return (await import("../tools/probe.js")).mountTools(context);
  },
};
