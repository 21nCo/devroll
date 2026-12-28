import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeConfiguration, initializePanelPolicy } from "../../review/src/cli/config.js";
import { LocalIsolatedExecutionAdapter } from "../../review/src/cli/execution.js";
import { DEFAULT_CONFIG, RepositoryMarkdownContextAdapter } from "../../review/src/core/index.js";
import { environmentValue, passedReceipts, testCommands, testValues } from "../../review/test/fixtures/test-receipts.js";
import { run } from "../src/index.js";
import { mountTools } from "../src/tools/review.js";

const harness = vi.hoisted(() => ({
  loaded: vi.fn(),
  preflight: vi.fn(async () => ({ ok: true, diagnostics: [] })),
}));
vi.mock("@devroll/review/cli", () => import("../../review/src/cli/index.js"));
vi.mock("@devroll/review/core", () => import("../../review/src/core/index.js"));
vi.mock("../../review/src/harness-codex/index.js", () => {
  harness.loaded();
  return { CodexHarnessAdapter: class {
    capabilities = { id: "codex", version: "codex-cli 0.154.0" };
    preflight = harness.preflight;
  } };
});

let folder: string;
let cwd: string;
let base: string;
let head: string;
let env: NodeJS.ProcessEnv;

const config = ".devroll/review/config.json";
const policy = ".devroll/review/policy.json";
const panel = ".devroll/review/panel.json";

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", timeout: 5000,
    env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-mcp-review-")));
  cwd = path.join(folder, "workspace");
  env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, XDG_STATE_HOME: path.join(folder, "state") };
  await mkdir(cwd);
  git("init", "-q");
  await initializeConfiguration(cwd);
  await initializePanelPolicy(cwd);
  await writeFile(path.join(cwd, "README.md"), "Fixture requirements\n");
  git("add", "--all");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  await writeFile(path.join(cwd, "src.txt"), "Fixture change\n");
  git("add", "src.txt");
  git("commit", "-qm", "head");
  head = git("rev-parse", "HEAD");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(folder, { recursive: true, force: true });
});

async function call(name: string, args: object) {
  const mounted = await mountTools({ cwd, env });
  try {
    const tool = mounted.set.tools.find(item => item.name === name)!;
    const { handler } = tool;
    return await handler(args as Record<string, unknown>, { cwd }, {
      signal: AbortSignal.timeout(10_000),
    } as Parameters<typeof handler>[2]);
  } finally {
    await mounted.close();
  }
}

async function trust(...files: string[]) {
  expect(await run(["mcp", "trust", ...files], { cwd, env, stdout: new PassThrough(), stderr: new PassThrough() })).toBe(0);
}

function workingRefusal(files: string[]) {
  return `Agent tools cannot use ${files.join(", ")} until you trust them: project configuration can run code on this computer. Review the files, then run in ${cwd}: devroll mcp trust ${files.join(" ")}`;
}

it("refuses single, panel and preflight before parsing or starting review components", async () => {
  const execution = vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "preflight").mockResolvedValue({ ok: true, diagnostics: [] });
  const context = vi.spyOn(RepositoryMarkdownContextAdapter.prototype, "preflight");
  await writeFile(path.join(cwd, config), "invalid JSON");
  for (const [name, files] of [
    ["devroll_review", [config, policy]],
    ["devroll_review_panel", [config, policy, panel]],
    ["devroll_review_preflight", [config, policy]],
  ] as const) {
    const result = await call(name, { base, head });
    const refusal = { error: "REVIEWFN_CONFIG_UNTRUSTED", message: workingRefusal([...files]) };
    expect(result).toMatchObject({ isError: true, structuredContent: refusal, content: [{ type: "text", text: JSON.stringify(refusal) }] });
  }
  await trust(config);
  expect(await call("devroll_review_panel", { base, head })).toMatchObject({
    isError: true, structuredContent: { error: "REVIEWFN_CONFIG_UNTRUSTED", message: workingRefusal([policy, panel]) },
  });
  expect(harness.loaded).not.toHaveBeenCalled();
  expect(harness.preflight).not.toHaveBeenCalled();
  expect(execution).not.toHaveBeenCalled();
  expect(context).not.toHaveBeenCalled();
  await expect(stat(path.join(cwd, ".devroll/review/output"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks the selected base text and passes only when the recorded digest matches it", async () => {
  const execution = vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "preflight").mockResolvedValue({ ok: true, diagnostics: [] });
  const original = { ...DEFAULT_CONFIG, inference: { provider: "openai", model: "test-model", auth: "action-proxy" } };
  const committed = JSON.stringify(original) + "\n";
  await rename(path.join(cwd, ".devroll/review"), path.join(cwd, ".reviewfn"));
  const legacyConfig = ".reviewfn/config.json";
  const configFile = path.join(cwd, legacyConfig);
  await writeFile(configFile, committed);
  git("add", "--all");
  git("commit", "-qm", "action proxy config");
  base = git("rev-parse", "HEAD");
  head = base;
  await mkdir(path.join(cwd, ".devroll/review"));
  await writeFile(path.join(cwd, config), "{}");
  await writeFile(configFile, committed + "\n");
  await trust(legacyConfig, ".reviewfn/policy.json");
  const args = { base, head, pullRequest: 17 };
  expect(await call("devroll_review_preflight", args)).toMatchObject({ isError: true, structuredContent: {
    error: "REVIEWFN_CONFIG_UNTRUSTED",
    message: `Agent tools cannot use ${legacyConfig} from commit ${base.slice(0, 12)}: it is not the version you trusted. Check out that commit, review the file, then run in ${cwd}: devroll mcp trust ${legacyConfig}`,
  } });
  expect(execution).not.toHaveBeenCalled();

  await writeFile(configFile, committed);
  await trust(legacyConfig);
  await writeFile(configFile, "{}");
  expect(await call("devroll_review_preflight", args)).toMatchObject({ isError: false, structuredContent: { ok: true } });
  expect(harness.preflight).toHaveBeenCalledOnce();
  expect(execution).toHaveBeenCalledOnce();
});

it("refuses a different panel file from the head before loading a harness", async () => {
  const file = path.join(cwd, panel);
  await trust(config, policy, panel);
  await writeFile(file, (await readFile(file, "utf8")) + "\n");
  git("add", panel);
  git("commit", "-qm", "different head panel bytes");
  head = git("rev-parse", "HEAD");

  expect(await call("devroll_review_panel", { base, head, pullRequest: 17 })).toMatchObject({
    isError: true, structuredContent: {
      error: "REVIEWFN_CONFIG_UNTRUSTED",
      message: `Agent tools cannot use ${panel} from commit ${head.slice(0, 12)}: it is not the version you trusted. Check out that commit, review the file, then run in ${cwd}: devroll mcp trust ${panel}`,
    },
  });
  expect(harness.loaded).not.toHaveBeenCalled();

  // Trusting the branch copy as the message says keeps the base copy trusted, so the run gets past the trust check.
  await trust(panel);
  expect(await call("devroll_review_panel", { base, head, pullRequest: 17 })).toMatchObject({
    isError: true, structuredContent: { error: "REVIEWFN_PREFLIGHT_FAILED" },
  });
});

it("reports without trust and runs plain Review preflight without a record", async () => {
  vi.spyOn(LocalIsolatedExecutionAdapter.prototype, "preflight").mockResolvedValue({ ok: true, diagnostics: [] });
  const output = path.join(cwd, ".devroll/review/output");
  await mkdir(output);
  const report = {
    change: { headCommit: head, baseCommit: base, mergeBaseCommit: base },
    configuration: { harness: { id: "codex", version: "fixture" }, inference: { provider: "openai", model: "test-model" } },
    execution: "completed", coverage: "complete", verdict: "ready", coverageReasons: [],
    requirements: [], findings: [], evidence: [], tests: [], uninspected: [], limitations: [],
  };
  await writeFile(path.join(output, "report.json"), JSON.stringify(report));
  expect(await call("devroll_review_report", {})).toMatchObject({ isError: false, structuredContent: { report } });
  // The tool shows the test commands of an older saved report in display form.
  env.FIXTURE_TOKEN = environmentValue;
  await writeFile(path.join(output, "report.json"), JSON.stringify({ ...report, tests: passedReceipts(testCommands, head) }));
  const older = JSON.stringify(await call("devroll_review_report", {}));
  expect(older).toContain("fixture-test");
  for (const value of testValues) expect(older).not.toContain(value);
  const argv = ["review", "preflight", "--base", base, "--head", head, "--json"];
  expect(await run(argv, { cwd, env, stdout: new PassThrough(), stderr: new PassThrough() })).toBe(0);
  expect(harness.preflight).toHaveBeenCalledOnce();
  await expect(readFile(path.join(env.XDG_STATE_HOME!, "devfn", "trust.json"))).rejects.toMatchObject({ code: "ENOENT" });
});
