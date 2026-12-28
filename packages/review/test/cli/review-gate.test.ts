import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeConfiguration } from "../../src/cli/config.js";
import { LocalIsolatedExecutionAdapter } from "../../src/cli/execution.js";
import { runReviewCli } from "../../src/cli/main.js";
import { DEFAULT_CONFIG, DEFAULT_POLICY, FileArtifactStore, ReviewFnError, sha256, type Assessment, type HarnessInput, type ReviewReport } from "../../src/core/index.js";
import { GitHubAdvisoryPublisher } from "../../src/github/index.js";
import { CodexHarnessAdapter } from "../../src/harness-codex/index.js";
import { slotOutput } from "../../src/testing/index.js";
import { passedReceipts, receiptEnvironment, receiptLog, refusedCommands, shownCommands, testCommands, testValues } from "../fixtures/test-receipts.js";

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

async function invoke(argv: string[], signal?: AbortSignal, env: NodeJS.ProcessEnv = environment) {
  const stdout: string[] = [], stderr: string[] = [];
  const exit = await runReviewCli(argv, { cwd: root, env, signal, stdout: text => stdout.push(text), stderr: text => stderr.push(text) });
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
  expect(JSON.parse(gated.stdout)).toMatchObject({
    verdict: reason, gate: { reason, passed: exit === 0 }, diffpanel: { coverage: "complete", verdict: reason },
  });
});

it("maps valid incomplete coverage, invalid validation, and failed execution separately", async () => {
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run");
  const argv = ["--base", base, "--head", head, "--json"];
  run.mockImplementation(async input => ({ ...completed(input), uninspected: [{ scope: "extra scope", reason: "unavailable" }] }));
  expect((await invoke(argv)).exit).toBe(0);
  const incomplete = await invoke(["--gate", ...argv]);
  expect(incomplete.exit).toBe(2);
  expect(JSON.parse(incomplete.stdout)).toMatchObject({ gate: { passed: false, reason: "incomplete" }, diffpanel: { coverage: "incomplete" } });
  run.mockImplementation(async input => ({ ...completed(input), assessments: [] }));
  expect((await invoke(argv)).exit).toBe(0);
  expect((await invoke(["--gate", ...argv])).exit).toBe(1);
  run.mockResolvedValue(slotOutput({ terminal: "failed", inspectedPaths: [] }));
  expect((await invoke(argv)).exit).toBe(1);
  expect((await invoke(["--gate", ...argv])).exit).toBe(1);
});

it("withholds a ready projection when the final configured test evidence is missing", async () => {
  const configFile = path.join(root, ".devroll/review/config.json");
  const command = ["fixture-test"];
  const config = JSON.parse(await readFile(configFile, "utf8"));
  config.execution.tests = [command];
  await writeFile(configFile, JSON.stringify(config));
  const log = Buffer.from("fixture log");
  const digest = sha256(log);
  const stdoutArtifact = `test-stdout-${digest}`;
  const stderrArtifact = `test-stderr-${digest}`;
  vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "run").mockResolvedValue([{
    id: `test-0-${sha256(JSON.stringify(command)).slice(0, 12)}`, command, cwd: ".", commit: head,
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", runtimeMs: 1000,
    exitCode: 0, signal: null, canceled: false, timedOut: false, stdoutArtifact, stderrArtifact,
    stdoutDigest: digest, stderrDigest: digest, limitations: [],
  }]);
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  let saved = false;
  const write = FileArtifactStore.prototype.writeReportCopies;
  vi.spyOn(FileArtifactStore.prototype, "writeReportCopies").mockImplementation(async function (this: FileArtifactStore, ...args) {
    await write.apply(this, args);
    saved = true;
  });
  const get = FileArtifactStore.prototype.get;
  const missing = vi.fn();
  vi.spyOn(FileArtifactStore.prototype, "get").mockImplementation(async function (this: FileArtifactStore, id) {
    if (id === stdoutArtifact && saved) { missing(); return undefined; }
    return id === stdoutArtifact || id === stderrArtifact ? log : get.call(this, id);
  });
  const result = await invoke(["--gate", "--base", base, "--head", head, "--json"]);
  expect(result.exit).toBe(2);
  expect(missing).toHaveBeenCalledOnce();
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ coverage: "complete", verdict: "ready", gate: { passed: false, reason: "incomplete" } });
  expect(output).not.toHaveProperty("diffpanel");
});

it("keeps credential values of test commands out of prompts and reports, and ties each receipt to its command", async () => {
  const configFile = path.join(root, ".devroll/review/config.json");
  const config = JSON.parse(await readFile(configFile, "utf8"));
  config.execution.tests = testCommands;
  await writeFile(configFile, JSON.stringify(config));
  const execute = vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "run").mockImplementation(async (_root, commit, commands) => passedReceipts(commands, commit));
  const get = FileArtifactStore.prototype.get;
  vi.spyOn(FileArtifactStore.prototype, "get").mockImplementation(async function (this: FileArtifactStore, id) {
    return id.startsWith("test-std") ? receiptLog : get.call(this, id);
  });
  const prompts: string[] = [];
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => { prompts.push(input.prompt); return completed(input); });
  const env = { ...environment, ...receiptEnvironment };
  const argv = ["--gate", "--base", base, "--head", head];
  const result = await invoke(argv, undefined, env);
  expect(result).toMatchObject({ exit: 0, stderr: "" });
  expect(execute.mock.calls[0][2]).toEqual(testCommands);
  const output = path.join(root, ".devroll/review/output");
  const saved = await readFile(path.join(output, "report.json"), "utf8");
  expect((JSON.parse(saved) as ReviewReport).tests.map(receipt => receipt.command.join(" "))).toEqual(shownCommands);
  const texts = [result.stdout, saved, await readFile(path.join(output, "report.md"), "utf8"), ...prompts];
  expect(texts).toHaveLength(4);
  for (const text of texts) for (const value of testValues) expect(text).not.toContain(value);

  for (const command of refusedCommands) {
    // Even a receipt that has the ID of the configured command belongs to the command it holds.
    for (const relabel of [false, true]) {
      execute.mockImplementation(async (_root, commit, commands) => passedReceipts([command, ...testCommands.slice(1)], commit)
        .map((receipt, index) => relabel ? { ...receipt, id: passedReceipts(commands, commit)[index].id } : receipt));
      const refused = await invoke([...argv, "--json"], undefined, env);
      expect(refused.exit).toBe(2);
      expect(JSON.parse(refused.stdout)).toMatchObject({ gate: { passed: false, reason: "incomplete" } });
    }
  }
});

it("shows and publishes an older saved report with its test commands in display form", async () => {
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  expect((await invoke(["--base", base, "--head", head])).exit).toBe(0);
  const file = path.join(root, ".devroll/review/output/report.json");
  const report = JSON.parse(await readFile(file, "utf8")) as ReviewReport;
  const older = JSON.stringify({ ...report, change: { ...report.change, pullRequest: 7 }, tests: passedReceipts(testCommands, head) });
  await writeFile(file, older);
  const env = { ...environment, ...receiptEnvironment };
  const publish = vi.spyOn(GitHubAdvisoryPublisher.prototype, "publish").mockResolvedValue({ status: "published" });
  const texts: string[] = [];
  for (const argv of [["report"], ["report", "--json"], ["render", "--input", file], ["render", "--input", file, "--json"]]) {
    const result = await invoke(argv, undefined, env);
    expect(result.exit).toBe(0);
    texts.push(result.stdout);
  }
  const published = await invoke(["publish", "--input", file, "--repository", "test-owner/test-repo", "--pull-request", "7", "--head", head,
    "--profile", DEFAULT_CONFIG.profile], undefined, { ...env, GITHUB_TOKEN: "test-api-token" });
  expect(published.exit).toBe(0);
  expect(publish).toHaveBeenCalledOnce();
  texts.push(JSON.stringify(publish.mock.calls[0][0]));
  for (const text of texts) {
    expect(text).toContain("fixture-test");
    for (const value of testValues) expect(text).not.toContain(value);
  }
  expect(await readFile(file, "utf8")).toBe(older);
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

it.each([false, true])("keeps a returned cancellation report with gate = %s", async gated => {
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  const argv = ["--base", base, "--head", head, "--json"];
  const ready = await invoke(argv);
  expect(ready.exit).toBe(0);
  const reportPath = JSON.parse(ready.stdout).report;
  const controller = new AbortController();
  run.mockImplementation(async () => {
    controller.abort();
    return slotOutput({ terminal: "canceled" });
  });
  expect(await invoke(gated ? ["--gate", ...argv] : argv, controller.signal)).toMatchObject({
    exit: gated ? 4 : 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_CANCELED"),
  });
  expect(JSON.parse(await readFile(reportPath, "utf8"))).toMatchObject({ execution: "canceled", coverage: "incomplete" });
  expect(await readFile(path.join(path.dirname(reportPath), "report.md"), "utf8")).toContain("Execution: **canceled**");
});

it("does not use a ready report from an earlier invocation and buffers stdout through retention", async () => {
  const run = vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  const argv = ["--gate", "--base", base, "--head", head, "--json"];
  const first = await invoke(argv);
  expect(first.exit).toBe(0);
  const reportPath = JSON.parse(first.stdout).report;
  expect((JSON.parse(await readFile(reportPath, "utf8")) as ReviewReport).verdict).toBe("ready");
  vi.spyOn(CodexHarnessAdapter.prototype, "preflight").mockResolvedValueOnce({ ok: false, diagnostics: [] });
  expect(await invoke(argv)).toMatchObject({ exit: 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_PREFLIGHT_FAILED") });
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

it.each([false, true])("checks the original checkout with full commit IDs when HEAD moves = %s", async moves => {
  git("commit", "--allow-empty", "-qm", "checkout");
  expect(git("rev-parse", "HEAD")).not.toBe(head);
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => {
    expect(input.change.headCommit).toBe(head);
    if (moves) git("checkout", "--quiet", "--detach", head);
    return completed(input);
  });
  const result = await invoke(["--gate", "--base", base, "--head", head, "--json"]);
  if (moves) {
    expect(result).toMatchObject({ exit: 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_STALE_HEAD") });
  } else {
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ gate: { passed: true, reason: "ready" } });
  }
});

it("allows advisory review with an unborn checkout HEAD and refuses a passing gate", async () => {
  git("symbolic-ref", "HEAD", "refs/heads/unborn");
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
  const argv = ["--base", base, "--head", head, "--json"];
  expect((await invoke(argv)).exit).toBe(0);
  expect(await invoke(["--gate", ...argv])).toMatchObject({ exit: 1, stdout: "", stderr: expect.stringContaining("REVIEWFN_STALE_HEAD") });
});

it("fails closed on container cleanup, preserving the advisory exit with a warning", async () => {
  vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => ({
    ...completed(input), cleanup: { container: "unconfirmed", containerName: "test-container" },
  }));
  const argv = ["--base", base, "--head", head];
  expect(await invoke(argv)).toMatchObject({ exit: 0, stderr: expect.stringContaining("could not confirm removal") });
  expect(await invoke(["--gate", ...argv])).toMatchObject({ exit: 1, stdout: "" });
});

describe("invalid review arguments", () => {
  async function expectRefusal(argv: string[], message: string) {
    const run = vi.spyOn(CodexHarnessAdapter.prototype, "run").mockImplementation(async input => completed(input));
    const result = await invoke(argv);
    expect(result).toMatchObject({ exit: 1, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject({ message });
    expect(CodexHarnessAdapter.prototype.preflight).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  }

  it.each(["--version", "help", "init", "preflight", "report", "render", "evaluate", "publish"])("rejects --gate with %s", async command => {
    await expectRefusal([command, "--gate", "--base", base, "--head", head], `Unknown option --gate for review ${command === "--version" ? "version" : command}.`);
  });

  it.each([
    [["--gate", "--help"], "--gate cannot be used with --help."],
    [["--gate", "--version"], "Unknown option --version for review review."],
    [["--gate=true"], "--gate takes no value."],
    [["--gate", "true"], "Unexpected argument true."],
    [["--gate", "--extra"], "Unknown option --extra for review review."],
    [["--gate", "--"], "Unknown option -- for review review."],
    [["review", "--gate"], "Unknown review command review."],
  ] as const)("rejects %j with otherwise valid refs", async (argv, message) => {
    await expectRefusal([...argv, "--base", base, "--head", head], message);
  });

  it("rejects a repeated --base with valid refs", async () => {
    await expectRefusal(["--gate", "--base", base, `--base=${base}`, "--head", head], "Duplicate option --base.");
  });

  it.each(["base", "head"])("rejects a missing --%s value", async missing => {
    const other = missing === "base" ? ["--head", head] : ["--base", base];
    await expectRefusal(["--gate", `--${missing}`, ...other], `--${missing} requires a value.`);
    await expectRefusal(["--gate", ...other, `--${missing}=`], `--${missing} requires a value.`);
  });
});

it("refuses panel initialization before splitting the selected legacy configuration", async () => {
  await rename(path.join(root, ".devroll/review"), path.join(root, ".reviewfn"));
  const plain = await invoke(["init"]);
  expect(plain).toMatchObject({ exit: 1, stdout: "" });
  expect(JSON.parse(plain.stderr)).toMatchObject({ message: "Refusing to overwrite .reviewfn/config.json." });
  const panel = await invoke(["init", "--panel"]);
  expect(panel).toMatchObject({ exit: 1, stdout: "" });
  expect(JSON.parse(panel.stderr).message).toBe("Refusing to write .devroll/review/panel.json beside an existing .reviewfn/config.json or .reviewfn/policy.json. Move .reviewfn to .devroll/review, or add .reviewfn/panel.json by hand.");
  await expect(stat(path.join(root, ".devroll/review"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(path.join(root, ".reviewfn/panel.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("supports new init JSON, the empty-group usage failure, and textual help and version", async () => {
  expect(await invoke([])).toMatchObject({ exit: 1, stderr: expect.stringContaining("Usage:") });
  expect(await invoke(["--help"])).toMatchObject({ exit: 0, stdout: expect.stringContaining("Devroll review") });
  expect(await invoke(["--version"])).toMatchObject({ exit: 0, stdout: expect.stringMatching(/^\d+\.\d+\.\d+\n$/) });
  expect(await invoke(["init", "--panel", "--json"])).toMatchObject({ exit: 0, stdout: '{"ok":true,"files":[".devroll/review/panel.json"]}\n' });
});
