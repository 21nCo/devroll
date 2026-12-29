import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runHostProgram } from "@diffpanel/git";
import { isRepositoryName, type HostSettings } from "./settings.js";

export const REPOSITORIES_KIND = "diffpanel.repositories/1";

export interface RepositoryFolder {
  /** `owner/name` on GitHub. */
  repository: string;
  /** The folder to open files from, or null when none was found or set ("Not found"). */
  folder: string | null;
  source: "set" | "found" | null;
}

export interface RepositoryReport {
  kind: typeof REPOSITORIES_KIND;
  repositories: RepositoryFolder[];
  warning?: string;
}

const name = "([A-Za-z0-9_.-]+)";
const userInfo = "(?:[^@/\\\\?#\\s]+@)?";
const forms = [
  new RegExp(`^https://${userInfo}github\\.com(?::443)?/${name}/${name}$`, "i"),
  new RegExp(`^${userInfo}github\\.com:${name}/${name}$`, "i"),
  new RegExp(`^ssh://${userInfo}github\\.com(?::22)?/${name}/${name}$`, "i"),
];

/** Extracts the case-preserving owner and name from a GitHub HTTPS, SCP or SSH remote. */
export function parseGithubRemote(remote: string): string | null {
  const url = remote.trim().replace(/\/$/, "").replace(/\.git$/, "");
  for (const form of forms) {
    const match = form.exec(url);
    if (match) {
      const candidate = `${match[1]}/${match[2]}`;
      return isRepositoryName(candidate) ? candidate : null;
    }
  }
  return null;
}

// Inherited repository variables (for example `GIT_DIR` from a hook) would override `git -C`.
// The Linear key stays out of every child process.
export function cleanEnvironment(): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && key !== "DIFFPANEL_LINEAR_API_KEY"));
  return { ...environment, GIT_TERMINAL_PROMPT: "0" };
}

export function isGitUnavailable(error: unknown): error is Error {
  // Lookup exhaustion has no syscall. Node's spawn errors can also use ENOENT, for instance when cwd disappears.
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT" && !("syscall" in error);
}

async function originOf(folder: string): Promise<string | null> {
  try {
    // A work tree has `.git` as a file, a clone as a folder; git handles both.
    await stat(join(folder, ".git"));
  } catch {
    return null;
  }
  try {
    // Git fetches from the first URL when origin has several.
    const { stdout } = await runHostProgram("git", ["config", "--null", "--get-all", "remote.origin.url"], {
      cwd: folder, timeout: 5_000, env: cleanEnvironment(),
    });
    return parseGithubRemote(stdout.split("\0")[0] ?? "");
  } catch (error) {
    if (isGitUnavailable(error)) throw error;
    return null;
  }
}

const GIT_CONCURRENCY = 8;

async function originsOf(folders: string[]): Promise<Array<string | null>> {
  const origins: Array<string | null> = new Array(folders.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < folders.length) {
      const index = next++;
      origins[index] = await originOf(folders[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, folders.length) }, worker));
  return origins;
}

async function children(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder, { withFileTypes: true }))
      // Symlinks may point at checkouts; `.git` is checked later. Dot-named folders can be repositories.
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(folder, entry.name))
      .sort();
  } catch {
    return [];
  }
}

export interface FindOptions {
  /** Repository roots Diffpanel has captured runs from. */
  capturedRoots: string[];
  /** Roots the owner added. */
  roots: string[];
}

/** GitHub owner and repository names are case-insensitive. */
export const repositoryKey = (repository: string): string => repository.toLowerCase();

/**
 * Maps `owner/name` to a checked-out folder. Scans the captured repositories, the folders
 * next to them, and one level inside each owner-added root. The first folder found wins.
 */
export async function findRepositories({ capturedRoots, roots }: FindOptions): Promise<Map<string, { repository: string; folder: string }>> {
  const found = new Map<string, { repository: string; folder: string }>();
  const parents = [...new Set([...capturedRoots.map((root) => dirname(root)), ...roots])];
  const candidates = [...new Set([...capturedRoots, ...(await Promise.all(parents.map(children))).flat()])];
  const origins = await originsOf(candidates);
  candidates.forEach((candidate, index) => {
    const repository = origins[index];
    if (repository && !found.has(repositoryKey(repository))) found.set(repositoryKey(repository), { repository, folder: candidate });
  });
  return found;
}

/**
 * Folders the owner set win over found ones. A set folder that is gone still shows as set.
 * A repository seen before (`settings.known`) with no folder now shows as not found.
 */
export async function reportRepositories(
  settings: HostSettings, { capturedRoots, allowMissingGit }: Pick<FindOptions, "capturedRoots"> & { allowMissingGit?: boolean },
): Promise<RepositoryReport> {
  let warning: string | undefined;
  const found = await findRepositories({ capturedRoots, roots: settings.roots }).catch((error: unknown) => {
    if (!allowMissingGit || !isGitUnavailable(error)) throw error;
    warning = error.message;
    return new Map<string, { repository: string; folder: string }>();
  });
  const names = new Map<string, string>();
  for (const repository of settings.known) names.set(repositoryKey(repository), repository);
  for (const [key, match] of found) names.set(key, match.repository);
  for (const key of Object.keys(settings.folders)) if (!names.has(key)) names.set(key, key);
  const repositories: RepositoryFolder[] = [...names].sort(([a], [b]) => a.localeCompare(b)).map(([key, repository]) => {
    const set = settings.folders[key];
    if (set !== undefined) return { repository, folder: set, source: "set" as const };
    const match = found.get(key);
    return match
      ? { repository, folder: match.folder, source: "found" as const }
      : { repository, folder: null, source: null };
  });
  return { kind: REPOSITORIES_KIND, repositories, ...(warning !== undefined && { warning }) };
}
