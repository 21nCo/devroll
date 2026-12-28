import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ReviewFile } from "diffpanel";
import { canonicalPath, resolvesInside } from "../../storage/src/assets/contained.js";

export function repositoryFilePath(repositoryRoot: string, filePath: string): string {
  const root = resolve(repositoryRoot);
  const candidate = resolve(root, filePath);
  const relativePath = relative(root, candidate);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Review file path escapes its repository: ${filePath}`);
  }
  return candidate;
}

export function workingFileCandidates(repositoryRoot: string, file: ReviewFile): string[] {
  const candidates = [file.filePath, file.oldPath].filter((path): path is string => Boolean(path));
  return [...new Set(candidates.map((path) => repositoryFilePath(repositoryRoot, path)))];
}

/**
 * The real location of the file's current path or, when that is missing, of its previous path. Null when neither exists.
 * Throws when a path leads out of the repository, also when the file is missing there, so that no other path is opened
 * in its place. A link with no target counts as leading out.
 */
export async function resolveWorkingFile(repositoryRoot: string, file: ReviewFile): Promise<string | null> {
  const candidates = workingFileCandidates(repositoryRoot, file);
  const root = await locationOf(repositoryRoot);
  if (root === undefined) return null;
  for (const candidate of candidates) {
    const location = await locationOf(candidate);
    if (root === null || location === null || !await resolvesInside(root, location ?? candidate)) {
      throw new Error(`Working file is not inside the reviewed repository: ${relative(repositoryRoot, candidate)}`);
    }
    if (location !== undefined) return location;
  }
  return null;
}

/** The real path, undefined when nothing is there, or null when its name is not valid text. */
async function locationOf(path: string): Promise<string | null | undefined> {
  try {
    return await canonicalPath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
