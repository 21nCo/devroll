import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewDecisionItem, ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkGitBases, freshnessOf } from "./git-basis.js";

type DecisionRequest = ReviewRequest & { items: ReviewDecisionItem[] };

const REPOSITORY = "octo/widget";

describe("git basis check", () => {
  let root: string;
  let remote: string;
  let checkout: string;

  // Fixtures ignore the developer's global Git configuration: no signing, no hooks.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", env }).trim();
  const commit = (folder: string, file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    git(folder, "add", file);
    git(folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `Change ${file}`);
    return git(folder, "rev-parse", "HEAD");
  };

  function request(basisCommit: string, evidencePaths: string[] | null, repo = REPOSITORY): DecisionRequest {
    return {
      schema: "diffpanel.review/1", reviewId: "r", revision: 1, title: "Test", ask: "Choose.",
      requestedBy: { agent: "Test" }, createdAt: "2026-06-01T08:00:00Z",
      groups: [{ id: "g", title: "G" }],
      items: [{
        id: "item", group: "g", title: "Item", summary: "Summary",
        actions: [
          { id: "a", kind: "accept", label: "Accept", outcome: "Accept." },
          { id: "b", kind: "reject", label: "Reject", outcome: "Reject." },
        ],
        recommended: "a", recommendationReason: "Because.", comment: { requiredFor: [] },
        evidence: (evidencePaths ?? []).map((path) => ({
          type: "code" as const, path, commit: basisCommit, startLine: 1, endLine: 1, excerpt: "x",
        })),
        basis: [{ kind: "git", repo, ref: "main", commit: basisCommit }],
      }],
    };
  }

  const check = async (basis: string, paths: string[] | null, folder: string | null = checkout) =>
    (await checkGitBases(request(basis, paths), () => folder))[0]!;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "diffpanel-basis-test-"));
    // The code under test drops GIT_* variables, so keep a developer's own Git configuration out another way.
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "xdg"));
    remote = join(root, "remote");
    checkout = join(root, "checkout");
    mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    execFileSync("git", ["clone", "-q", remote, checkout], { env, stdio: "ignore" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps an item current when the head has not moved", async () => {
    const base = commit(remote, "a.txt", "one\n");
    expect(await check(base, ["a.txt"])).toMatchObject({ status: "current", checks: [{ status: "current" }] });
  });

  it("keeps an item current when the head moved but its evidence did not", async () => {
    const base = commit(remote, "a.txt", "one\n");
    commit(remote, "b.txt", "other\n");
    expect((await check(base, ["a.txt"])).status).toBe("current");
  });

  it("marks an item stale with the files, line counts and commits that touched its evidence", async () => {
    const base = commit(remote, "a.txt", "one\ntwo\n");
    commit(remote, "b.txt", "other\n");
    const changed = commit(remote, "a.txt", "one\nthree\nfour\n");
    expect(await check(base, ["a.txt"])).toMatchObject({
      status: "stale",
      checks: [{ status: "stale", change: {
        files: [{ path: "a.txt", additions: 2, deletions: 1 }],
        commits: [{ commit: changed, subject: "Change a.txt" }],
      } }],
    });
  });

  it("marks an item with a git basis and no evidence paths stale when the head moved", async () => {
    const base = commit(remote, "a.txt", "one\n");
    expect((await check(base, null)).status).toBe("current");
    commit(remote, "b.txt", "other\n");
    expect(await check(base, null)).toMatchObject({
      status: "stale", checks: [{ change: { files: [{ path: "b.txt" }], commits: [{}] } }],
    });
  });

  it("does not treat evidence paths as patterns", async () => {
    const base = commit(remote, "a.md", "one\n");
    commit(remote, "a.md", "two\n");
    expect((await check(base, [":(glob)*.md"])).status).toBe("current");
    expect((await check(base, ["a.md"])).status).toBe("stale");
  });

  it("checks from the top of the checkout when the mapped folder is inside it", async () => {
    mkdirSync(join(remote, "src"));
    const base = commit(remote, "src/a.txt", "one\n");
    execFileSync("git", ["-C", checkout, "pull", "-q"], { env });
    commit(remote, "src/a.txt", "two\n");
    expect((await check(base, ["src/a.txt"], join(checkout, "src"))).status).toBe("stale");
  });

  it("does not let evidence in another repository make this repository's basis stale", async () => {
    const base = commit(remote, "a.txt", "one\n");
    commit(remote, "b.txt", "other\n");
    const other = request(base, ["x.ts"]);
    other.items[0]!.evidence = [{ type: "code", repo: "octo/other", path: "x.ts", commit: base, startLine: 1, endLine: 1, excerpt: "x" }];
    expect((await checkGitBases(other, () => checkout))[0]!.status).toBe("current");
  });

  it("compares each ref with its own head when refs are checked together", async () => {
    const base = commit(remote, "a.txt", "one\n");
    git(remote, "branch", "develop");
    commit(remote, "a.txt", "two\n");
    git(remote, "checkout", "-q", "develop");
    commit(remote, "c.txt", "three\n");
    git(remote, "checkout", "-q", "main");
    const both = request(base, ["a.txt"]);
    const second = structuredClone(both.items[0]!);
    second.id = "other";
    second.basis = [{ kind: "git", repo: REPOSITORY, ref: "develop", commit: base }];
    both.items.push(second);
    const results = await checkGitBases(both, () => checkout);
    expect(results.map(({ itemId, status }) => [itemId, status])).toEqual([["item", "stale"], ["other", "current"]]);
  });

  it("never lets a review request write refs in the checkout", async () => {
    const base = commit(remote, "a.txt", "one\n");
    git(checkout, "pull", "-q");
    git(checkout, "branch", "victim");
    const victim = git(checkout, "rev-parse", "victim");
    commit(remote, "a.txt", "two\n");
    for (const ref of ["+main:victim", "main:victim", "refs/heads/*:refs/heads/*", "main^", "a b"]) {
      const bad = request(base, null);
      bad.items[0]!.basis = [{ kind: "git", repo: REPOSITORY, ref, commit: base }];
      expect((await checkGitBases(bad, () => checkout))[0]!.status).toBe("not-rechecked");
    }
    expect(git(checkout, "rev-parse", "victim")).toBe(victim);
    expect(git(checkout, "for-each-ref", "refs/diffpanel")).toBe("");
  });

  it("leaves the checkout's tracking refs alone and reads refs with non-ASCII names", async () => {
    const base = commit(remote, "a.txt", "one\n");
    git(checkout, "pull", "-q");
    git(remote, "branch", "release/café");
    const tracking = git(checkout, "rev-parse", "origin/main");
    commit(remote, "a.txt", "two\n");
    expect((await check(base, ["a.txt"])).status).toBe("stale");
    expect(git(checkout, "rev-parse", "origin/main")).toBe(tracking);
    const accented = request(base, ["a.txt"]);
    accented.items[0]!.basis = [{ kind: "git", repo: REPOSITORY, ref: "release/café", commit: base }];
    expect((await checkGitBases(accented, () => checkout))[0]!.status).toBe("current");
  });

  it("resolves an abbreviated basis commit to the full commit", async () => {
    const base = commit(remote, "a.txt", "one\n");
    expect((await check(base.slice(0, 10), ["a.txt"])).status).toBe("current");
    commit(remote, "a.txt", "two\n");
    expect((await check(base.slice(0, 10), ["a.txt"])).status).toBe("stale");
  });

  it("reads tags with a plus sign, checkouts with a trailing space, and ignores a branch named like the commit", async () => {
    const base = commit(remote, "a.txt", "one\n");
    git(remote, "tag", "v1.2.3+build.4");
    commit(remote, "a.txt", "two\n");
    const tagged = request(base, ["a.txt"]);
    tagged.items[0]!.basis = [{ kind: "git", repo: REPOSITORY, ref: "v1.2.3+build.4", commit: base }];
    expect((await checkGitBases(tagged, () => checkout))[0]!.status).toBe("current");
    const spaced = join(root, "check out ");
    execFileSync("git", ["clone", "-q", remote, spaced], { env, stdio: "ignore" });
    expect((await check(base, ["a.txt"], spaced)).status).toBe("stale");
    // A local branch spelled like the abbreviation must not stand in for the commit.
    git(checkout, "pull", "-q");
    git(checkout, "branch", base.slice(0, 10), "main");
    expect((await check(base.slice(0, 10), ["a.txt"])).status).toBe("stale");
  });

  it("is not redirected by an inherited GIT_DIR", async () => {
    const base = commit(remote, "a.txt", "one\n");
    commit(remote, "a.txt", "two\n");
    vi.stubEnv("GIT_DIR", join(root, "elsewhere"));
    try {
      expect((await check(base, ["a.txt"])).status).toBe("stale");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a missing folder as not re-checked, not stale", async () => {
    const base = commit(remote, "a.txt", "one\n");
    expect(await check(base, ["a.txt"], null)).toMatchObject({
      status: "not-rechecked", checks: [{ reason: "No folder is set for this repository." }],
    });
  });

  it("names the mapped checkout when its folder is gone", async () => {
    const base = commit(remote, "a.txt", "one\n");
    const gone = join(root, "gone");
    expect(await check(base, ["a.txt"], gone)).toMatchObject({
      status: "not-rechecked", checks: [{ reason: expect.stringContaining(gone) }],
    });
  });

  it("reports a fetch failure as not re-checked, not stale", async () => {
    const base = commit(remote, "a.txt", "one\n");
    commit(remote, "a.txt", "two\n");
    git(checkout, "remote", "set-url", "origin", join(root, "gone"));
    const result = await check(base, ["a.txt"]);
    expect(result.status).toBe("not-rechecked");
    expect(result.checks[0]!.reason).toMatch(/^Git failed:/);
  });

  it("refuses a basis that could be read as a git option", async () => {
    const base = commit(remote, "a.txt", "one\n");
    const bad = request(base, null);
    bad.items[0]!.basis = [{ kind: "git", repo: REPOSITORY, ref: "--upload-pack=x", commit: base }];
    expect((await checkGitBases(bad, () => checkout))[0]!.status).toBe("not-rechecked");
  });

  it("clears only items it could verify, and never clears an item with bases it did not check", () => {
    const entry = (itemId: string, status: "current" | "stale" | "not-rechecked", covered = true) =>
      ({ itemId, status, covered, checks: [] });
    expect(freshnessOf([
      entry("cleared", "current"), entry("mixed", "current", false), entry("failed", "not-rechecked"), entry("new", "stale"),
    ])).toEqual({ stale: ["new"], current: ["cleared"] });
  });
});
