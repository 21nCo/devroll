import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ReviewFile } from "diffpanel";
import { canonicalPath, resolvesInside } from "../../storage/src/assets/contained.js";
import { openUnlinked, provesOpenFile } from "./library-file.js";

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
  const prefix = root?.endsWith(sep) ? root : `${root}${sep}`;
  for (const candidate of candidates) {
    const location = await locationOf(candidate);
    // An existing location is compared itself: looking it up again could find another one than the one returned.
    if (root === null || location === null || !(location?.startsWith(prefix) ?? await resolvesInside(root, candidate))) {
      throw outsideRepository(relative(repositoryRoot, candidate));
    }
    if (location !== undefined) return location;
  }
  return null;
}

/**
 * The bytes of the file at `location`, a real path from `resolveWorkingFile`. Throws unless the open file they are read
 * from is the one at that path, so a folder that is a link for a moment never delivers bytes from elsewhere. Windows
 * cannot say where an open file is: there the path has to lead to itself and to the same file while that file is open.
 */
export async function readAtLocation(location: string): Promise<Buffer> {
  const proven = provesOpenFile();
  const descriptor = proven ? openUnlinked(location) : openSync(location, "r");
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile()) throw new Error(`${location} is not a file.`);
    if (!proven) {
      const same = await locationOf(location) === location ? statSync(location, { bigint: true }) : undefined;
      if (same?.ino !== opened.ino || same.dev !== opened.dev) throw new Error(`${location} leads to another file.`);
    }
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function outsideRepository(filePath: string): Error {
  return new Error(`Working file is linked out of the reviewed repository, or to nothing: ${filePath}`);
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
