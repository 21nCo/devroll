import { lstat } from "node:fs/promises";
import path from "node:path";

import { isCommitId } from "./change.js";
import { ReviewFnError } from "./errors.js";
import { resolveTrustedExecutable } from "./executable.js";
import { runGit } from "./panel/git.js";

export const REVIEW_DIRECTORY = ".devroll/review";
export const LEGACY_REVIEW_DIRECTORY = ".reviewfn";
export const REVIEW_FILES = ["config.json", "policy.json", "panel.json"] as const;
export type ReviewDirectory = typeof REVIEW_DIRECTORY | typeof LEGACY_REVIEW_DIRECTORY;

export async function reviewGit(root: string, args: string[], signal?: AbortSignal, maxOutputBytes = 1024 * 1024): Promise<string> {
  const git = await resolveTrustedExecutable("git");
  const timeout = AbortSignal.timeout(120_000);
  return runGit(git, args, {
    cwd: root, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    maxOutputBytes, maxStderrBytes: maxOutputBytes,
    env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
}

export async function resolveReviewCommit(root: string, ref: string, signal?: AbortSignal): Promise<string> {
  const commit = (await reviewGit(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], signal).catch(error => {
    if (typeof (error as { code?: unknown }).code !== "number") throw error;
    throw new Error(`Cannot resolve ${JSON.stringify(ref)} to a commit: ${(error as Error).message}`, { cause: error });
  })).trim();
  if (!isCommitId(commit)) throw new Error("Expected a full commit ID from Git.");
  return commit;
}

export function reviewTreePath(file: string): string {
  if (!file || path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || /^[A-Za-z]:/.test(file)
    || file.split(/[\\/]/).some(part => part === ".." || part === "")) {
    throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", "Trusted review paths must be repository-relative.");
  }
  return path.posix.normalize(file.replaceAll("\\", "/"));
}

async function treeEntry(root: string, commit: string, file: string, signal?: AbortSignal): Promise<string> {
  if (!isCommitId(commit)) throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", "Trusted review reads require a frozen commit.");
  return reviewGit(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", file], signal);
}

export async function readReviewTreeFile(root: string, commit: string, file: string, maxBytes: number, signal?: AbortSignal): Promise<string | undefined> {
  const relative = reviewTreePath(file);
  const entry = await treeEntry(root, commit, relative, signal);
  if (!entry) return undefined;
  const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(entry);
  if (!match || entry.slice(match[0].length) !== relative + "\0") {
    throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `The review file ${relative} at ${commit} is not a regular file.`);
  }
  const size = Number((await reviewGit(root, ["cat-file", "-s", match[2]], signal)).trim());
  if (!Number.isSafeInteger(size) || size > maxBytes) {
    throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `The review file ${relative} at ${commit} exceeds ${maxBytes} bytes.`);
  }
  return reviewGit(root, ["cat-file", "blob", match[2]], signal, maxBytes);
}

export async function reviewPathExists(file: string): Promise<boolean> {
  try { await lstat(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Select a single directory for a working tree or one immutable commit tree. */
export async function resolveReviewDirectory(root: string, commit?: string, signal?: AbortSignal): Promise<ReviewDirectory> {
  for (const directory of [REVIEW_DIRECTORY, LEGACY_REVIEW_DIRECTORY] as const) {
    if (commit !== undefined) {
      if (!isCommitId(commit)) throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", "Review folder selection requires a frozen commit.");
      const entries = await reviewGit(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", ...REVIEW_FILES.map(file => `${directory}/${file}`)], signal);
      if (entries) return directory;
    } else if ((await Promise.all(REVIEW_FILES.map(file => reviewPathExists(path.join(root, directory, file))))).some(Boolean)) {
      return directory;
    }
  }
  return REVIEW_DIRECTORY;
}
