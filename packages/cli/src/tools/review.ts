import { defineTool } from "@devroll/tools";
import { z } from "zod";
import type { MountedTools } from "../contracts.js";
import { argumentValue, executeJson, jsonResult, valueOption, type ExecutorContext } from "./executor.js";
import { workspacePath, WorkspacePathError } from "./workspace.js";

const refs = {
  base: argumentValue,
  head: argumentValue,
  issue: argumentValue.optional(),
  pullRequest: z.int().positive().optional(),
  targetBranch: argumentValue.optional(),
};
const preflightInput = z.strictObject(refs);
const singleInput = z.strictObject({ ...refs, gate: z.boolean().optional() });
const panelInput = z.strictObject({ ...refs, since: argumentValue.optional(), gate: z.boolean().optional() });
const reportInput = z.strictObject({ panel: z.boolean().optional() });

function revisionOptions(input: z.output<typeof preflightInput>): string[] {
  return [
    ...valueOption("base", input.base),
    ...valueOption("head", input.head),
    ...valueOption("issue", input.issue),
    ...valueOption("pull-request", input.pullRequest),
    ...valueOption("target-branch", input.targetBranch),
  ];
}

async function verifyReviewPaths(cwd: string, command: string, panel: boolean): Promise<void> {
  for (const directory of [".devroll/review", ".reviewfn"]) {
    const filenames = ["config.json", "policy.json", "panel.json"];
    if (command === "report") filenames.push(panel ? "output/panel-report.json" : "output/report.json");
    for (const file of filenames) {
      await workspacePath(cwd, `${directory}/${file}`, "Review file", { kind: "file", allowMissing: true });
    }
    if (command === "review" || command === "panel") {
      await workspacePath(cwd, `${directory}/output/artifacts`, "Review output", { kind: "directory", allowMissing: true });
      if (command === "panel") {
        await workspacePath(cwd, `${directory}/artifacts`, "Review artifacts", { kind: "directory", allowMissing: true });
      }
    }
  }
}

export async function mountTools(context: ExecutorContext): Promise<MountedTools> {
  const { cwd, env = process.env } = context;
  function command<Schema extends z.ZodType>(
    name: "review" | "panel" | "preflight" | "report",
    description: string,
    input: Schema,
    args: (input: z.output<Schema>) => string[],
  ) {
    return defineTool({
      name: name === "review" ? "devroll_review" : `devroll_review_${name}`,
      description,
      input,
      annotations: { readOnlyHint: false },
      async handler(value, _context, extra) {
        const argv = args(value);
        try { await verifyReviewPaths(cwd, name, name === "report" && argv.includes("--panel")); }
        catch (error) {
          if (!(error instanceof WorkspacePathError)) throw error;
          return jsonResult({ error: "REVIEWFN_CONFIG_INVALID", message: error.message }, true);
        }
        const { runReviewCli } = await import("@devroll/review/cli");
        return executeJson(runReviewCli, name === "review" ? argv : [name, ...argv], cwd, env, extra.signal);
      },
    });
  }

  return {
    set: {
      name: "review",
      tools: [
        command("review", "Run a single review and retain evidence", singleInput, input => [
          ...revisionOptions(input), ...(input.gate ? ["--gate"] : []),
        ]),
        command("panel", "Run the configured review panel", panelInput, input => [
          ...revisionOptions(input), ...valueOption("since", input.since), ...(input.gate ? ["--gate"] : []),
        ]),
        command("preflight", "Check review configuration and prerequisites", preflightInput, revisionOptions),
        command("report", "Read the saved single or panel report", reportInput, input => input.panel ? ["--panel"] : []),
      ],
    },
    async close() {},
  };
}
