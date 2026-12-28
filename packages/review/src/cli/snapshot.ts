import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { sha256 } from "../core/canonical.js";
import { isCommitId, sinceRangeError } from "../core/change.js";
import { ReviewFnError } from "../core/errors.js";
import { gitNull } from "../core/git-null.js";
import { reviewGit, resolveReviewCommit as resolveCommit } from "../core/review-directory.js";
import { redactRepositoryRemote } from "../github/git.js";

export interface ReviewSnapshot {
  root: string;
  base: string;
  head: string;
  targetBranch: string;
}

export interface FrozenReview {
  root: string;
  base: string;
  head: string;
  since?: string;
  checkoutHead: string | undefined;
  targetBranch: string;
  repository: string;
  refs: ReadonlyArray<{ ref: string; commit: string }>;
}

export { resolveCommit };

export async function freezeReview(root: string, refs: { base: string; head: string; since?: string; targetBranch?: string }, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<FrozenReview> {
  const git = (args: string[]) => reviewGit(root, args, signal);
  const resolved = new Map<string, Promise<string>>();
  const resolve = (ref: string) => {
    const existing = resolved.get(ref);
    if (existing) return existing;
    const pending = resolveCommit(root, ref, signal);
    resolved.set(ref, pending);
    return pending;
  };
  const [base, head, since, symbolicBase, repository, checkoutHead] = await Promise.all([
    resolve(refs.base),
    resolve(refs.head),
    refs.since === undefined ? undefined : resolve(refs.since),
    // After the base resolves, so that a base that does not exist is always reported by name.
    refs.targetBranch === undefined ? resolve(refs.base).then(() => git(["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refs.base])) : "",
    reviewRepository(root, signal),
    resolve("HEAD").catch(() => undefined),
  ]);
  if (since !== undefined) {
    const mergeBase = (await git(["merge-base", base, head])).trim();
    const reason = await sinceRangeError(since, mergeBase, head, async (ancestor, descendant) => {
      try { await git(["merge-base", "--is-ancestor", ancestor, descendant]); return true; }
      catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; }
    });
    if (reason) throw new ReviewFnError("REVIEWFN_SINCE_NOT_ANCESTOR", reason);
  }
  const targetBranch = refs.targetBranch ?? (symbolicBase.startsWith("refs/") ? symbolicBase.trim().replace(/^refs\/(heads|remotes)\//, "") : environment.GITHUB_BASE_REF ?? "unknown");
  return { root, base, head, since, checkoutHead, targetBranch, repository, refs: [
    { ref: refs.base, commit: base }, { ref: refs.head, commit: head },
    ...(refs.since === undefined ? [] : [{ ref: refs.since, commit: since! }]),
  ] };
}

async function reviewRepository(root: string, signal?: AbortSignal): Promise<string> {
  const raw = await reviewGit(root, ["config", "--local", "--get", "remote.origin.url"], signal).catch(error => {
    if ((error as { code?: unknown }).code === 1) return "";
    throw error;
  });
  const remote = raw.trim();
  if (/^(?:https|ssh|git):\/\//.test(remote)) {
    const url = URL.parse(remote);
    if (url?.hostname) return redactRepositoryRemote(url.toString());
  } else if (/^(?:[^@\s/]+@)?[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/.test(remote)) {
    return redactRepositoryRemote(remote);
  }
  const common = (await reviewGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).trim();
  return `local-${sha256(await realpath(common))}`;
}

export async function reviewStillCurrent(frozen: FrozenReview, signal?: AbortSignal): Promise<boolean> {
  if (frozen.checkoutHead === undefined) return false;
  try {
    const [repository, checkoutHead, ...commits] = await Promise.all([
      reviewRepository(frozen.root, signal),
      resolveCommit(frozen.root, "HEAD", signal),
      ...frozen.refs.map(({ ref, commit }) => isCommitId(ref) && ref === commit ? commit : resolveCommit(frozen.root, ref, signal)),
    ]);
    return repository === frozen.repository && checkoutHead === frozen.checkoutHead
      && frozen.refs.every(({ commit }, index) => commits[index] === commit);
  } catch {
    return false;
  }
}

export async function createReviewSnapshot(root: string, owned: string, base: string, head: string, targetBranch?: string, environment: NodeJS.ProcessEnv = process.env, frozen?: FrozenReview): Promise<ReviewSnapshot> {
  const inputs = frozen ?? await freezeReview(root, { base, head, targetBranch }, environment);
  const snapshot = path.join(owned, "checkout");
  await reviewGit(root, ["-c", `core.hooksPath=${gitNull}`, "clone", "--template=", "--no-local", "--no-checkout", "--", root, snapshot]);
  // info/attributes outranks every committed .gitattributes, including nested files. With `!diff`, Git decides from a file's content whether it is binary.
  await mkdir(path.join(snapshot, ".git", "info"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(snapshot, ".git", "info", "attributes"), "* -text -eol -working-tree-encoding -filter -ident !diff\n", { mode: 0o600 });
  await reviewGit(snapshot, ["-c", `core.hooksPath=${gitNull}`, "-c", `core.attributesFile=${gitNull}`, "-c", "core.autocrlf=false", "checkout", "--detach", inputs.head]);
  await reviewGit(snapshot, ["remote", "set-url", "origin", inputs.repository]);
  return { root: snapshot, base: inputs.base, head: inputs.head, targetBranch: inputs.targetBranch };
}

export function removeSnapshot(directory: string): Promise<void> {
  return rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
