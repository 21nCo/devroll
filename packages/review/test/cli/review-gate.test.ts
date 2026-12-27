import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeConfiguration } from "../../src/cli/config.js";
import { LocalIsolatedExecutionAdapter } from "../../src/cli/execution.js";
import { runReviewCli } from "../../src/cli/main.js";
import { DEFAULT_CONFIG, DEFAULT_POLICY, FileArtifactStore, ReviewFnError, type Assessment, type HarnessInput, type ReviewReport } from "../../src/core/index.js";
import { CodexHarnessAdapter } from "../../src/harness-codex/index.js";
import { slotOutput } from "../../src/testing/index.js";

let root: string, base: string, head: string;
const environment = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
const categories = [...new Set([...DEFAULT_POLICY.requiredCategories, ...DEFAULT_CONFIG.review.categories])];

function git(...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", timeout: 5_000, env: { ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function completed(input: HarnessInput, status: Assessment["status"] = "implemented") {
  const requirements = categories.map((category, index) => ({
    id: `R${index + 1}`, statement: "Return the fixture value", sources: [{ sourceId: "repo:README.md", anchor: "L1" }],
    category, scope: "fixture", classification: "mandatory" as const, dependencies: [], extraction: { harness: "fixture", promptDigest: "test-prompt" },
  }));
  return slotOutput({
    requirements,
    assessments: requirements.map(({ id }) => ({ requirementId: id, status, reasoning: "Fixture evidence", gaps: [], confidence: 1, evidenceIds: ["E1"] })),
    evidence: [{ id: "E1", kind: "code", description: "Fixture implementation", code: { commit: input.change.headCommit, path: "src.txt", startLine: 1 } }],
    inspectedPaths: ["src.txt"],
  });
}

async function invoke(argv: string[], signal?: AbortSignal) {
  const stdout: string[] = [], stderr: string[] = [];
  const exit = await runReviewCli(argv, { cwd: root, env: environment, signal, stdout: text => stdout.push(text), stderr: text => stderr.push(text) });
  return { exit, stdout: stdout.join(""), stderr: stderr.join("") };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "devroll-live-gate-"));
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/test-owner/test-repo.git");
  await initializeConfiguration(root);
  const config = { ...DEFAULT_CONFIG, context: [{ adapter: "repository-markdown", paths: ["README.md"] }] };
  await writeFile(path.join(root, ".devroll/review/config.json"), JSON.stringify(config));
  await writeFile(path.join(root, "README.md"), "Return the fixture value.\n");
  await writeFile(path.join(root, "src.txt"), "before\n");
  git("add", "--all");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  await writeFile(path.join(root, "src.txt"), "after\n");
  git("commit", "-qam", "head");
  head = git("rev-parse", "HEAD");
  vi.spyOn(CodexHarnessAdapter.prototype, "preflight").mockResolvedValue({ ok: true, diagnostics: [] });
  vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "preflight").mockResolvedValue({ ok: true, diagnostics: [] });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

it.each([
  ["ready", "implemented", 0], ["changes_requested", "missing", 5], ["needs_verification", "unverified", 5],
] as const)("maps the validated %s verdict", async (reason, status, exit) => {
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input, status));
  const argv = ["--head", head, "--json", "--base", base];
  const advisory = await invoke(argv);
  expect(advisory.exit).toBe(0);
  expect(JSON.parse(advisory.stdout)).toMatchObject({ verdict: reason, coverage: "complete" });
  expect(JSON.parse(advisory.stdout)).not.toHaveProperty("gate");
  const gated = await invoke(["--gate", ...argv]);
  expect(gated.exit).toBe(exit);
  expect(JSON.parse(gated.stdout)).toMatchObject({ verdict: reason, gate: { reason, passed: exit === 0 } });
});

it("maps valid incomplete coverage, invalid validation, and failed execution separately", async () => {
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run");
  const argv = ["--base", base, "--head", head, "--json"];
  run.mockImplementation(async input => ({ ...completed(input), uninspected: [{ scope: "extra scope", reason: "unavailable" }] }));
  expect((await invoke(argv)).exit).toBe(0);
  expect((await invoke(["--gate", ...argv])).exit).toBe(2);
  run.mockImplementation(async input => ({ ...completed(input), assessments: [] }));
  expect((await invoke(argv)).exit).toBe(0);
  expect((await invoke(["--gate", ...argv])).exit).toBe(1);
  run.mockResolvedValue(slotOutput({ terminal: "failed", inspectedPaths: [] }));
  expect((await invoke(argv)).exit).toBe(1);
  expect((await invoke(["--gate", ...argv])).exit).toBe(1);
});

it("maps thrown and late cancellation to advisory 1 or gated 4 with no stdout", async () => {
  const argv = ["--base", base, "--head", head, "--json"];
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run");
  run.mockImplementation(async input => completed(input));
  const preflight = vi.spyOn(CodexHarnessAdapter.prototype, "preflight");
  preflight.mockRejectedValueOnce(new ReviewFnError("REVIEWFN_CANCELED", "Canceled fixture."));
  expect(await invoke(["--gate", ...argv])).toMatchObject({ exit: 4, stdout: "" });
  for (const gated of [false, true]) {
    const controller = new AbortController();
    const write = FileArtifactStore.prototype.writeReportCopies;
    const hook = vi.spyOn(FileArtifactStore.prototype, "writeReportCopies").mockImplementation(function (this: FileArtifactStore, ...args) {
      controller.abort();
      return write.apply(this, args);
    });
    expect(await invoke(gated ? ["--gate", ...argv] : argv, controller.signal)).toMatchObject({ exit: gated ? 4 : 1, stdout: "" });
    hook.mockRestore();
  }
});

it("does not use a ready report from an earlier invocation and buffers stdout through retention", async () => {
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  const argv = ["--gate", "--base", base, "--head", head, "--json"];
  const first = await invoke(argv);
  expect(first.exit).toBe(0);
  const reportPath = JSON.parse(first.stdout).report;
  expect((JSON.parse(await readFile(reportPath, "utf8")) as ReviewReport).verdict).toBe("ready");
  vi.spyOn(CodexHarnessAdapter.prototype, "preflight").mockRejectedValueOnce(new Error("fixture preflight failed"));
  expect(await invoke(argv)).toMatchObject({ exit: 1, stdout: "" });
  expect((JSON.parse(await readFile(reportPath, "utf8")) as ReviewReport).verdict).toBe("ready");
  expect(run).toHaveBeenCalledTimes(1);
  vi.spyOn(FileArtifactStore.prototype, "deleteExpired").mockResolvedValueOnce({ deleted: [], errors: ["retention fixture"] });
  expect(await invoke(argv)).toMatchObject({ exit: 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_RETENTION_CLEANUP_FAILED") });
});

it("rejects a single gated run when a mutable local ref changes during review", async () => {
  git("branch", "to-review", head);
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => {
    expect(input.change.headCommit).toBe(head);
    git("update-ref", "refs/heads/to-review", base);
    return completed(input);
  });
  expect(await invoke(["--gate", "--base", base, "--head", "to-review"])).toMatchObject({
    exit: 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_STALE_HEAD"),
  });
});

it("fails closed on container cleanup, preserving the advisory exit with a warning", async () => {
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => ({
    ...completed(input), cleanup: { container: "unconfirmed", containerName: "test-container" },
  }));
  const argv = ["--base", base, "--head", head];
  expect(await invoke(argv)).toMatchObject({ exit: 0, stderr: expect.stringContaining("could not confirm removal") });
  expect(await invoke(["--gate", ...argv])).toMatchObject({ exit: 1, stdout: "" });
});

it.each([
  ["--gate", "--help"], ["--gate", "--version"], ["--version", "--gate"], ["help", "--gate"],
  ["init", "--gate"], ["preflight", "--gate"], ["report", "--gate"], ["render", "--gate"],
  ["evaluate", "--gate"], ["publish", "--gate"], ["--gate=true"], ["--gate", "true"],
  ["--gate", "--extra"], ["--gate", "--base", "--head", "HEAD"], ["--gate", "--head="],
  ["--gate", "--base", "HEAD", "--base=HEAD"], ["--gate", "--"], ["review", "--gate"],
])("refuses invalid argv %j", async (...argv) => {
  expect(await invoke(argv)).toMatchObject({ exit: 1, stdout: "" });
});

it("supports new init JSON, the empty-group usage failure, and textual help and version", async () => {
  expect(await invoke([])).toMatchObject({ exit: 1, stderr: expect.stringContaining("Usage:") });
  expect(await invoke(["--help"])).toMatchObject({ exit: 0, stdout: expect.stringContaining("Devroll review") });
  expect(await invoke(["--version"])).toMatchObject({ exit: 0, stdout: expect.stringMatching(/^\d+\.\d+\.\d+\n$/) });
  expect(await invoke(["init", "--panel", "--json"])).toMatchObject({ exit: 0, stdout: '{"ok":true,"files":[".devroll/review/panel.json"]}\n' });
});
