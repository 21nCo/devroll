import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isRepositoryName, type HostSettings } from "./settings.js";

const run = promisify(execFile);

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
}

const name = "([A-Za-z0-9_.-]+)";
const forms = [
  new RegExp(`^https://github\\.com/${name}/${name}$`),
  new RegExp(`^git@github\\.com:${name}/${name}$`),
  new RegExp(`^ssh://git@github\\.com/${name}/${name}$`),
];

/** Matches `https://github.com/o/n(.git)`, `git@github.com:o/n(.git)` and `ssh://git@github.com/o/n(.git)` only. */
export function parseGithubRemote(remote: string): string | null {
  const url = remote.trim();
  for (const form of forms) {
    const match = form.exec(url.endsWith(".git") ? url.slice(0, -4) : url);
    if (match) {
      const candidate = `${match[1]}/${match[2]}`;
      return isRepositoryName(candidate) ? candidate : null;
    }
  }
  return null;
}

async function originOf(folder: string): Promise<string | null> {
  try {
    // A work tree has `.git` as a file, a clone as a folder; git handles both.
    await stat(join(folder, ".git"));
    const { stdout } = await run("git", ["-C", folder, "config", "--get", "remote.origin.url"], {
      timeout: 5_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return parseGithubRemote(stdout);
  } catch {
    return null;
  }
}

async function children(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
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

/**
 * Maps `owner/name` to a checked-out folder. Scans the captured repositories, the folders
 * next to them, and one level inside each owner-added root. The first folder found wins.
 */
export async function findRepositories({ capturedRoots, roots }: FindOptions): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const parents = [...new Set([...capturedRoots.map((root) => dirname(root)), ...roots])];
  const candidates = [...new Set([...capturedRoots, ...(await Promise.all(parents.map(children))).flat()])];
  const origins = await Promise.all(candidates.map((candidate) => originOf(candidate)));
  candidates.forEach((candidate, index) => {
    const repository = origins[index];
    if (repository && !found.has(repository)) found.set(repository, candidate);
  });
  return found;
}

/** Folders the owner set win over found ones. A set folder that is gone still shows as set. */
export async function reportRepositories(settings: HostSettings, options: FindOptions): Promise<RepositoryReport> {
  const found = await findRepositories({ ...options, roots: settings.roots });
  const names = new Set([...found.keys(), ...Object.keys(settings.folders)]);
  const repositories: RepositoryFolder[] = [...names].sort().map((repository) => {
    const set = settings.folders[repository];
    if (set !== undefined) return { repository, folder: set, source: "set" as const };
    const folder = found.get(repository) ?? null;
    return { repository, folder, source: folder === null ? null : "found" as const };
  });
  return { kind: REPOSITORIES_KIND, repositories };
}

