import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class WorkspacePathError extends Error {}

export function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function relativeWithin(root: string, absolute: string, label: string): string {
  const relative = path.relative(root, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkspacePathError(`${label} must stay inside the MCP workspace.`);
  }
  return relative;
}

/** Inspect each existing component, including dangling links, before handing a path to an executor. */
export async function workspacePath(
  root: string,
  input: string,
  label: string,
  options: { kind: "file" | "directory"; allowMissing?: boolean },
): Promise<string> {
  if (!input || input.includes("\0")) throw new WorkspacePathError(`${label} is not a valid path.`);
  const relative = relativeWithin(root, path.resolve(root, input), label);
  const segments = relative ? relative.split(path.sep) : [];
  let canonical = root;
  try {
    if (await realpath(root) !== root) throw new WorkspacePathError("The MCP workspace path changed.");
    for (const [index, segment] of segments.entries()) {
      const candidate = path.join(canonical, segment);
      try {
        await lstat(candidate);
      } catch (error) {
        if (options.allowMissing && isMissingPath(error)) return path.join(canonical, ...segments.slice(index));
        throw error;
      }
      canonical = await realpath(candidate);
      relativeWithin(root, canonical, label);
      if (index < segments.length - 1 && !(await stat(canonical)).isDirectory()) {
        throw new WorkspacePathError(`${label} must traverse directories.`);
      }
    }
    const entry = await stat(canonical);
    if (options.kind === "directory" ? !entry.isDirectory() : !entry.isFile()) {
      throw new WorkspacePathError(`${label} must name a regular ${options.kind}.`);
    }
    return canonical;
  } catch (error) {
    if (error instanceof WorkspacePathError) throw error;
    throw new WorkspacePathError(`${label} could not be verified inside the MCP workspace.`);
  }
}
