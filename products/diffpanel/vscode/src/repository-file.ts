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
 * Throws when the path found leads out of the repository.
 */
export async function resolveWorkingFile(repositoryRoot: string, file: ReviewFile): Promise<string | null> {
  for (const candidate of workingFileCandidates(repositoryRoot, file)) {
    let root: string | null;
    let location: string | null;
    try {
      root = await canonicalPath(repositoryRoot);
      location = await canonicalPath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (root === null || location === null || !await resolvesInside(root, location)) {
      throw new Error(`Working file is not inside the reviewed repository: ${relative(repositoryRoot, candidate)}`);
    }
    return location;
  }
  return null;
}
