import { checkProject, loadProjectConfig, resolveFramesDirectory } from "@designplane/core/node";
import type { CommandResult } from "./shared.js";

/** `designplane check`: exit code 1 while anything stands between the project and a clean hand-off. */
export async function runCheck(projectRoot: string): Promise<CommandResult> {
  const framesDirectory = resolveFramesDirectory(await loadProjectConfig(projectRoot));
  const result = await checkProject(projectRoot, framesDirectory);
  if (result.ok) return { exitCode: 0, data: result, lines: ["Designplane check passed."] };
  return {
    exitCode: 1,
    data: result,
    lines: [
      `Designplane check found ${result.problems.length} problem${result.problems.length === 1 ? "" : "s"}:`,
      ...result.problems.map((problem) => `  ${problem.code}  ${problem.filePath ?? "(project)"}\n    ${problem.message}`),
    ],
  };
}
