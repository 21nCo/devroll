import { describeLoadedAdapters, loadAgentAdapters } from "@devroll/iteration/server";
import type { CommandResult } from "./shared.js";

/**
 * `designplane agents`: the agents the canvas chat can run (Claude Code, Codex, and every adapter named in the
 * user's adapters file) with the reason for each one that was skipped. It imports the adapters, as the daemon does
 * when it starts.
 */
export async function runAgents(options: { readonly file?: string } = {}): Promise<CommandResult> {
  const [{ claudeCode }, { codex }] = await Promise.all([import("@devroll/harness/claude-code"), import("@devroll/harness/codex")]);
  const builtIn = { "claude-code": claudeCode, codex };
  const loaded = await loadAgentAdapters({ builtIn, ...(options.file === undefined ? {} : { file: options.file }) });
  return {
    exitCode: 0,
    data: { builtIn: Object.keys(builtIn), file: loaded.file, problem: loaded.problem, adapters: loaded.results },
    lines: describeLoadedAdapters(loaded, Object.keys(builtIn)),
  };
}
