import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkGitBases, nextStaleItems } from "./git-basis.js";

const REPOSITORY = "octo/widget";

describe("git basis check", () => {
  let root: string;
  let remote: string;
  let checkout: string;

  const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
  const commit = (folder: string, file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    git(folder, "add", file);
    git(folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", `Change ${file}`);
    return git(folder, "rev-parse", "HEAD");
  };

  function request(basisCommit: string, evidencePaths: string[] | null, repo = REPOSITORY): ReviewRequest {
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
    remote = join(root, "remote");
    checkout = join(root, "checkout");
    mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    execFileSync("git", ["clone", "-q", remote, checkout]);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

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
    const base = commit(remote, "a.txt", "one\n");
    commit(remote, "a.txt", "two\n");
    expect((await check(base, [":(glob)*.md"])).status).toBe("current");
  });

  it("reports a missing folder as not re-checked, not stale", async () => {
    const base = commit(remote, "a.txt", "one\n");
    expect(await check(base, ["a.txt"], null)).toMatchObject({
      status: "not-rechecked", checks: [{ reason: "No folder is set for this repository." }],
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

  it("keeps earlier stale items it could not re-check, and clears those now current", () => {
    const entry = (itemId: string, status: "current" | "stale" | "not-rechecked") => ({ itemId, status, checks: [] });
    expect(nextStaleItems(["kept", "cleared", "linear"], [entry("kept", "not-rechecked"), entry("cleared", "current"), entry("new", "stale")]))
      .toEqual(["kept", "linear", "new"]);
  });
});
