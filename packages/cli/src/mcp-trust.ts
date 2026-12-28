import { realpath } from "node:fs/promises";
import { defaultStateDir, projectRelativePath, readWorkspaceConfiguration, trustProject } from "@devroll/dev/config";
import type { CommandContext } from "./contracts.js";

export async function recordMcpTrust(files: readonly string[], context: CommandContext): Promise<number> {
  const root = await realpath(context.cwd);
  const stateDir = defaultStateDir(context.env);
  const checked = await Promise.all(files.map(async input => {
    const { path, digest } = await readWorkspaceConfiguration(root, input, `FILE ${JSON.stringify(input)}`);
    return { path, digest };
  }));
  for (const { path, digest } of checked) await trustProject(root, path, stateDir, digest, { keepPrevious: true });
  for (const { path } of checked) context.stdout.write(`Trusted ${projectRelativePath(root, path)} for agent tools in ${root}.\n`);
  context.stdout.write("Trust ends when a file changes.\n");
  return 0;
}
