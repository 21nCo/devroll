import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkGitBases } from "./basis/git-basis.js";
import { findRepositories, reportRepositories } from "./host/repositories.js";
import { emptySettings } from "./host/settings.js";

const exec = vi.hoisted(() => vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>());
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: Object.assign(() => undefined, { [promisify.custom]: exec }),
}));

const commit = "a".repeat(40);
const request: ReviewRequest = {
  schema: "diffpanel.review/1", reviewId: "review", revision: 1, title: "Test", ask: "Choose.",
  requestedBy: { agent: "Test" }, createdAt: "2026-06-01T08:00:00Z",
  groups: [{ id: "g", title: "Group" }],
  items: [{
    id: "item", group: "g", title: "Item", summary: "Summary",
    actions: [{ id: "accept", kind: "accept", label: "Accept", outcome: "Accept." }],
    recommended: "accept", recommendationReason: "Example.", comment: { requiredFor: [] },
    basis: [{ kind: "git", repo: "example/project", ref: "main", commit }],
  }],
};
const missingGit = "Git was not found. Install Git and add its installation directory to PATH.";

describe.skipIf(process.platform === "win32")("CLI Git operations", () => {
  let root: string;
  let checkout: string;
  let executable: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "diffpanel-cli-lookup-")));
    checkout = join(root, "checkout");
    executable = join(root, "bin", "git");
    await mkdir(join(checkout, ".git"), { recursive: true });
    await mkdir(dirname(executable));
    await writeFile(executable, "", { mode: 0o755 });
    vi.stubEnv("PATH", dirname(executable));
    exec.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function discover() {
    return findRepositories({ capturedRoots: [checkout], roots: [] });
  }

  it("reads Git configuration using the selected executable", async () => {
    exec.mockResolvedValue({ stdout: "https://github.com/example/project.git\0", stderr: "" });
    expect((await discover()).get("example/project")).toEqual({ repository: "example/project", folder: checkout });
    expect(exec).toHaveBeenCalledExactlyOnceWith(executable, ["config", "--null", "--get-all", "remote.origin.url"],
      expect.objectContaining({ cwd: checkout, env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }) }));
  });

  it("checks the basis using the selected executable", async () => {
    exec.mockImplementation(async (_file, [, , command, option]) => ({
      stdout: option === "--show-toplevel" ? checkout : command === "cat-file" ? "commit" : commit,
      stderr: "",
    }));
    expect((await checkGitBases(request, () => checkout))[0]?.status).toBe("current");
    expect(exec.mock.calls.map(([file, args]) => [file, args[2]])).toEqual(
      ["rev-parse", "fetch", "rev-parse", "update-ref", "rev-parse", "cat-file"].map((command) => [executable, command]),
    );
  });

  it("reports missing Git in discovery and basis status", async () => {
    vi.stubEnv("PATH", "");
    await expect(discover()).rejects.toMatchObject({ code: "ENOENT", message: missingGit });
    expect((await checkGitBases(request, () => checkout))[0]?.checks).toMatchObject([
      { status: "not-rechecked", reason: missingGit },
    ]);
    expect(exec).not.toHaveBeenCalled();
  });

  it("returns saved folders with a discovery warning when Git is unavailable", async () => {
    vi.stubEnv("PATH", "");
    const settings = { ...emptySettings(), folders: { "example/project": checkout } };
    await expect(reportRepositories(settings, { capturedRoots: [checkout], allowMissingGit: true })).resolves.toMatchObject({
      repositories: [{ repository: "example/project", source: "set", folder: checkout }],
      warning: missingGit,
    });
  });

  it("continues discovery after a candidate folder disappears", async () => {
    exec.mockImplementationOnce(async () => {
      await rm(checkout, { recursive: true });
      throw Object.assign(new Error("Working directory is unavailable"), { code: "ENOENT", syscall: "spawn git" });
    });
    expect((await discover()).size).toBe(0);
    expect(exec).toHaveBeenCalledOnce();
  });

  it("reports Git in discovery when its interpreter is missing", async () => {
    await writeFile(executable, `#!${join(root, "missing-interpreter")}\n`, { mode: 0o755 });
    const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    exec.mockImplementation(promisify(execFile) as unknown as typeof exec);
    await expect(discover()).rejects.toMatchObject({ code: "ENOENT", message: missingGit });
    await expect(reportRepositories(emptySettings(), { capturedRoots: [checkout], allowMissingGit: true }))
      .resolves.toMatchObject({ warning: missingGit });
  });
});
