import { runProcess } from "@diffpanel/git";
import type { ReviewRequest, ReviewRequestItem } from "diffpanel";
import { repositoryKey } from "../host/repositories.js";

export const FETCH_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 10_000;

type GitBasis = Extract<ReviewRequestItem["basis"][number], { kind: "git" }>;

export interface BasisChange {
  files: Array<{ path: string; additions: number; deletions: number }>;
  commits: Array<{ commit: string; subject: string }>;
}

export interface BasisCheck {
  repository: string;
  ref: string;
  status: "current" | "stale" | "not-rechecked";
  /** Why the basis was not re-checked. */
  reason?: string;
  /** What moved on the item's evidence paths. Empty when the item has none and the head moved. */
  change?: BasisChange;
}

export interface ItemBasisCheck {
  itemId: string;
  status: BasisCheck["status"];
  checks: BasisCheck[];
}

/** Maps `owner/name` to its checked-out folder, or null when none is known. */
export type FolderLookup = (repository: string) => string | null;

const git = (folder: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) =>
  runProcess("git", ["-C", folder, ...args], folder, { timeoutMs }).then(({ stdout }) => stdout.toString("utf8"));

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

function evidencePaths(item: ReviewRequestItem, basis: GitBasis): string[] {
  const paths = new Set<string>();
  for (const evidence of item.evidence ?? []) {
    if (evidence.type !== "code" && evidence.type !== "diff") continue;
    if (evidence.repo !== undefined && repositoryKey(evidence.repo) !== repositoryKey(basis.repo)) continue;
    paths.add(evidence.path);
  }
  return [...paths].sort();
}

async function changesOnPaths(folder: string, from: string, to: string, paths: string[]): Promise<BasisChange> {
  const scope = paths.length ? ["--", ...paths] : [];
  // Literal pathspecs: evidence paths are file names, not patterns.
  const [numstat, log] = await Promise.all([
    git(folder, ["--literal-pathspecs", "diff", "--numstat", "-z", "--no-renames", `${from}..${to}`, ...scope]),
    git(folder, ["--literal-pathspecs", "log", "--format=%H%x09%s", `${from}..${to}`, ...scope]),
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

async function currentHead(folder: string, ref: string): Promise<string> {
  await git(folder, ["fetch", "--no-tags", "--quiet", "origin", ref], FETCH_TIMEOUT_MS);
  return (await git(folder, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
}

/**
 * Compares each git basis with the head of its ref in the mapped checkout. An item is stale
 * only when one of its evidence paths changed, or when it has none and the head moved.
 * With no mapped folder, or when git fails, the basis is "not re-checked", never stale.
 */
export async function checkGitBases(request: ReviewRequest, folderOf: FolderLookup): Promise<ItemBasisCheck[]> {
  const heads = new Map<string, Promise<string>>();
  const check = async (item: ReviewRequestItem, basis: GitBasis): Promise<BasisCheck> => {
    const base = { repository: basis.repo, ref: basis.ref };
    const notChecked = (reason: string): BasisCheck => ({ ...base, status: "not-rechecked", reason });
    // Options and revision syntax from a review request must not reach git.
    if (basis.ref.startsWith("-") || !/^[0-9a-f]{7,64}$/i.test(basis.commit)) return notChecked("The basis is not a branch or commit git can read.");
    const folder = folderOf(basis.repo);
    if (folder === null) return notChecked("No folder is set for this repository.");
    try {
      const key = `${repositoryKey(basis.repo)}\0${basis.ref}`;
      if (!heads.has(key)) heads.set(key, currentHead(folder, basis.ref));
      const head = await heads.get(key)!;
      if (head.startsWith(basis.commit.toLowerCase())) return { ...base, status: "current" };
      const paths = evidencePaths(item, basis);
      const change = await changesOnPaths(folder, basis.commit, head, paths);
      return paths.length && change.files.length === 0 ? { ...base, status: "current" } : { ...base, status: "stale", change };
    } catch (error) {
      return notChecked(`Git failed: ${failure(error)}`);
    }
  };

  const items = request.items.filter((item) => item.basis.some(({ kind }) => kind === "git"));
  return Promise.all(items.map(async (item) => {
    const checks = await Promise.all(item.basis.flatMap((basis) => basis.kind === "git" ? [check(item, basis)] : []));
    const status = checks.some((entry) => entry.status === "stale") ? "stale"
      : checks.some((entry) => entry.status === "not-rechecked") ? "not-rechecked" : "current";
    return { itemId: item.id, status, checks };
  }));
}

/** Items to mark stale now: freshly stale ones, plus earlier ones this check could not clear. */
export function nextStaleItems(previous: readonly string[], checked: readonly ItemBasisCheck[]): string[] {
  const byItem = new Map(checked.map((entry) => [entry.itemId, entry.status]));
  return [...new Set([
    ...previous.filter((id) => byItem.get(id) !== "current"),
    ...checked.filter(({ status }) => status === "stale").map(({ itemId }) => itemId),
  ])];
}
