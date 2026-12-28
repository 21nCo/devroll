import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { hostProgram } from "@diffpanel/git";
import { isDecisionItem, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import { cleanEnvironment, isGitUnavailable, repositoryKey } from "../host/repositories.js";

export const FETCH_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_CONCURRENCY = 8;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

type GitBasis = Extract<ReviewDecisionItem["basis"][number], { kind: "git" }>;

export interface BasisChange {
  files: Array<{ path: string; additions: number; deletions: number }>;
  commits: Array<{ commit: string; subject: string }>;
}

export interface BasisCheck {
  /** Set for a git basis. */
  repository?: string;
  ref?: string;
  /** Set for a Linear basis. */
  issue?: string;
  /** The latest Linear update, when it made the basis stale. */
  updatedAt?: string;
  status: "current" | "stale" | "not-rechecked";
  /** Why the basis was not re-checked. */
  reason?: string;
  /** What moved on the item's evidence paths. Lists every file when the item has none and the head moved. */
  change?: BasisChange;
}

export interface ItemBasisCheck {
  itemId: string;
  status: BasisCheck["status"];
  /** False when the item also has bases this check does not cover (Linear), so it cannot clear staleness. */
  covered: boolean;
  checks: BasisCheck[];
}

/** Maps `owner/name` to its checked-out folder, or null when none is known. */
export type FolderLookup = (repository: string) => string | null;

const exec = promisify(execFile);

// A branch or tag name written as a plain path: never a refspec (`+`, `:`, `*`), option or revision expression.
const plainRef = (ref: string) =>
  ref !== "@" && !/\p{Cc}/u.test(ref) && !/[\s:*^~?[\\]|@\{/.test(ref) &&
  !/^[-/.+]|\/\/|\.\.|[/.]$|\.lock(\/|$)|\/\./.test(ref);

async function git(folder: string, args: string[], signal?: AbortSignal, timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { file, env } = await hostProgram("git", cleanEnvironment(), folder);
  const { stdout } = await exec(file, ["-C", folder, ...args], {
    timeout, signal, env, maxBuffer: MAX_OUTPUT_BYTES, killSignal: "SIGKILL",
  });
  return stdout;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

interface EvidenceScope {
  /** Whether the item cites any file at all, in any repository. */
  cited: boolean;
  paths: string[];
}

function evidenceScope(item: ReviewDecisionItem, basis: GitBasis): EvidenceScope {
  const paths = new Set<string>();
  let cited = false;
  for (const evidence of item.evidence ?? []) {
    if (evidence.type !== "code" && evidence.type !== "diff") continue;
    cited = true;
    if (evidence.repo === undefined || repositoryKey(evidence.repo) === repositoryKey(basis.repo)) paths.add(evidence.path);
  }
  return { cited, paths: [...paths].sort() };
}

async function changesOnPaths(root: string, from: string, to: string, paths: string[], signal?: AbortSignal): Promise<BasisChange> {
  const scope = paths.length ? ["--", ...paths] : [];
  // Literal pathspecs: evidence paths are file names, not patterns.
  const base = ["--literal-pathspecs", "-c", "diff.ignoreSubmodules=none"];
  const [numstat, log] = await Promise.all([
    git(root, [...base, "diff", "--numstat", "-z", "--no-renames", "--ignore-submodules=none", `${from}..${to}`, ...scope], signal),
    git(root, [...base, "log", "--format=%H%x09%s", `${from}..${to}`, ...scope], signal),
  ]);
  const files = numstat.split("\0").filter(Boolean).map((entry) => {
    const [added = "", deleted = "", ...path] = entry.split("\t");
    // Binary files show "-" for both counts.
    return { path: path.join("\t"), additions: Number(added) || 0, deletions: Number(deleted) || 0 };
  });
  const commits = log.split("\n").filter(Boolean).map((line) => {
    const [commit = "", ...subject] = line.split("\t");
    return { commit, subject: subject.join("\t") };
  });
  return { files, commits };
}

/** Resolves a full or abbreviated object id, never a branch or tag of the same spelling. */
async function resolveCommit(root: string, id: string, signal?: AbortSignal): Promise<string> {
  const candidates = (await git(root, ["rev-parse", `--disambiguate=${id.toLowerCase()}`], signal)).split("\n").filter(Boolean);
  const commits: string[] = [];
  for (const candidate of candidates) {
    if ((await git(root, ["cat-file", "-t", candidate], signal)).trim() === "commit") commits.push(candidate);
  }
  if (commits.length !== 1) throw new Error(commits.length ? `${id} matches several commits` : `${id} is not a known commit`);
  return commits[0]!;
}

/** Fetches into a private ref, so concurrent checks and the owner's own fetches never share `FETCH_HEAD`. */
async function fetchHead(root: string, ref: string, signal?: AbortSignal): Promise<string> {
  const target = `refs/diffpanel/recheck/${randomUUID()}`;
  try {
    await git(root, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "--refmap=", "--no-prune", "--no-recurse-submodules", "origin", `+${ref}:${target}`], signal, FETCH_TIMEOUT_MS);
    return (await git(root, ["rev-parse", "--verify", `${target}^{commit}`], signal)).trim();
  } finally {
    await git(root, ["update-ref", "-d", target]).catch(() => undefined);
  }
}

/** Runs at most `limit` tasks at once. */
async function pool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/**
 * Compares each git basis with the head of its ref in the mapped checkout. An item is stale
 * only when one of its evidence paths changed, or when it cites no files at all and the head moved.
 * With no mapped folder, or when git fails, the basis is "not re-checked", never stale.
 */
export async function checkGitBases(
  request: ReviewRequest, folderOf: FolderLookup, signal?: AbortSignal,
): Promise<ItemBasisCheck[]> {
  const roots = new Map<string, Promise<string>>();
  const heads = new Map<string, Promise<string>>();
  const results = new Map<string, Promise<BasisCheck>>();
  const root = (folder: string) => {
    // The mapped folder may be inside a checkout; pathspecs are relative to its top.
    if (!roots.has(folder)) roots.set(folder, git(folder, ["rev-parse", "--show-toplevel"], signal).then((out) => out.replace(/\r?\n$/, "")));
    return roots.get(folder)!;
  };

  const check = async (item: ReviewDecisionItem, basis: GitBasis): Promise<BasisCheck> => {
    const base = { repository: basis.repo, ref: basis.ref };
    const notChecked = (reason: string): BasisCheck => ({ ...base, status: "not-rechecked", reason });
    if (!plainRef(basis.ref) || !/^[0-9a-f]{7,64}$/i.test(basis.commit)) {
      return notChecked("The basis is not a branch or commit git can read.");
    }
    const scope = evidenceScope(item, basis);
    try {
      const folder = folderOf(basis.repo);
      if (folder === null) return notChecked("No folder is set for this repository.");
      const top = await root(folder);
      const headKey = `${top}\0${basis.ref}`;
      if (!heads.has(headKey)) heads.set(headKey, fetchHead(top, basis.ref, signal));
      const head = await heads.get(headKey)!;
      // Abbreviations resolve against the fetched objects, and must be unique.
      const basisCommit = await resolveCommit(top, basis.commit, signal);
      if (head === basisCommit) return { ...base, status: "current" };
      // The item cites files, but none in this repository: nothing here can make it stale.
      if (scope.cited && scope.paths.length === 0) return { ...base, status: "current" };
      const change = await changesOnPaths(top, basisCommit, head, scope.paths, signal);
      return scope.paths.length && change.files.length === 0 ? { ...base, status: "current" } : { ...base, status: "stale", change };
    } catch (error) {
      if (isGitUnavailable(error)) return notChecked(failure(error));
      return notChecked(`Git failed: ${failure(error)}`);
    }
  };

  const items = request.items.filter(isDecisionItem).filter((item) => item.basis.some(({ kind }) => kind === "git"));
  // Items that share a basis and evidence paths share one comparison.
  const tasks = items.flatMap((item) => item.basis.flatMap((basis) => {
    if (basis.kind !== "git") return [];
    const { cited, paths } = evidenceScope(item, basis);
    const key = JSON.stringify([repositoryKey(basis.repo), basis.ref, basis.commit.toLowerCase(), cited, paths]);
    return [{ item, basis, key }];
  }));
  const settled = await pool(tasks.map(({ item, basis, key }) => async () => {
    if (!results.has(key)) results.set(key, check(item, basis));
    return results.get(key)!;
  }), GIT_CONCURRENCY);

  let position = 0;
  return items.map((item) => {
    const gitBases = item.basis.filter(({ kind }) => kind === "git").length;
    const checks = settled.slice(position, position += gitBases);
    const status = checks.some((entry) => entry.status === "stale") ? "stale"
      : checks.some((entry) => entry.status === "not-rechecked") ? "not-rechecked" : "current";
    return { itemId: item.id, status, covered: gitBases === item.basis.length, checks };
  });
}

/** What the check learned: items now stale, and items it can show are current. Others keep their mark. */
export function freshnessOf(checked: readonly ItemBasisCheck[]): { stale: string[]; current: string[] } {
  return {
    stale: checked.filter(({ status }) => status === "stale").map(({ itemId }) => itemId),
    current: checked.filter(({ status, covered }) => status === "current" && covered).map(({ itemId }) => itemId),
  };
}
