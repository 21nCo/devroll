import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import {
  consumerEnv, installConsumer, packFamily, run, verifyInstalledPackage, withConsumerDirectory,
} from "./verify-devroll-consumer.mjs";

const root = resolve(import.meta.dirname, "..");
const requiredDocs = [
  "README.md", "ADR-0001-FIRST-RELEASE.md", "docs/configuration.md", "docs/security.md", "docs/github-action.md",
  "docs/report-schema.md", "docs/evaluation.md", "action/action.yml", "evaluation/data6-pr153.json",
  "evaluation/data6-pr153-metrics.json", "evaluation/data6-pr153-baseline.md",
];

export async function verifyReviewDocs(directory = join(root, "packages", "review")) {
  const files = new Map(await Promise.all(requiredDocs.map(async (file) =>
    [file, await readFile(join(directory, file), "utf8")])));
  for (const [file, text] of files) {
    assert.doesNotMatch(text, /\/Users\/|\/home\/|[A-Za-z]:\\Users\\/, `${file} contains a machine-specific path`);
    assert.doesNotMatch(text, /\b(?:TODO|FIXME|placeholder|coming soon)\b/i, `${file} contains deferred content`);
  }
  const evaluation = JSON.parse(files.get("evaluation/data6-pr153.json"));
  const metrics = JSON.parse(files.get("evaluation/data6-pr153-metrics.json"));
  assert(evaluation.cases[0].retrospective);
  assert.match(evaluation.pullRequest.base, /^[a-f0-9]{40}$/);
  assert.match(evaluation.pullRequest.head, /^[a-f0-9]{40}$/);
  assert.equal(metrics.sampleSize, evaluation.cases.length);
  assert(metrics.limitations.length > 0);

  const action = load(files.get("action/action.yml"));
  assert.equal(action.inputs["codex-api-base-url"].required, true);
  for (const name of Object.keys(action.inputs)) assert.doesNotMatch(name, /key|token|secret/i);
  for (const step of action.runs.steps) {
    for (const name of Object.keys(step.env ?? {})) assert.doesNotMatch(name, /(?:_KEY|_TOKEN|_SECRET)$/i);
  }
}

async function consumerSmoke(cwd) {
  const fixture = join(cwd, "fixture");
  await mkdir(fixture);
  const cli = join(cwd, "node_modules", ".bin", "devroll");
  const filterConfig = join(cwd, "host-filter.config");
  const filterMarker = join(cwd, "host-filter-ran");
  const filterScript = join(cwd, "host-filter.cjs");
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(filterScript, `require("node:fs").writeFileSync(${JSON.stringify(filterMarker)}, "test-filter-ran");
process.stdout.write(require("node:fs").readFileSync(0));\n`);

  const env = {
    ...consumerEnv,
    GITHUB_ACTIONS: undefined,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_EVENT_PULL_REQUEST_NUMBER: undefined,
    GITHUB_BASE_REF: "unrelated-workflow-base",
    GIT_CONFIG_GLOBAL: filterConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: undefined,
    REVIEWFN_SMOKE_AUTH: "test-token",
  };
  const git = (...args) => run("git", args, fixture, { env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const review = (...args) => run(cli, ["review", ...args], fixture, { env, timeout: 60_000 });
  for (const direction of ["smudge", "clean"]) {
    git("config", "--file", filterConfig, `filter.reviewfn-fixture.${direction}`, `${quote(process.execPath)} ${quote(filterScript)}`);
  }
  git("config", "--file", filterConfig, "filter.reviewfn-fixture.required", "true");

  const fixtureSource = `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { DEFAULT_CONFIG, DEFAULT_POLICY, ReviewCoordinator, resolveTrustedExecutable } from "@devroll/review";
    import { runReviewCli, TEST_IMAGE } from "@devroll/review/cli";
    import { CliHarnessAdapter } from "@devroll/review/harness-cli";
    import { ClaudeCodeHarnessAdapter } from "@devroll/review/harness-claude-code";
    for (const entry of [ReviewCoordinator, runReviewCli, CliHarnessAdapter, ClaudeCodeHarnessAdapter]) {
      assert.equal(typeof entry, "function");
    }
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 30000 });
    execFileSync("docker", ["image", "inspect", TEST_IMAGE], { timeout: 30000 });
    const gitExecutable = await resolveTrustedExecutable("git");
    const fixture = process.argv[2];
    const harness = join(process.cwd(), "fixture-codex.cjs");
    const program = [
      "#!" + process.execPath,
      "const fs = require('node:fs');",
      "const cp = require('node:child_process');",
      "if (process.argv.includes('--version')) { console.log('fixture-codex 1'); process.exit(0); }",
      "const git = (...args) => cp.execFileSync(" + JSON.stringify(gitExecutable) + ", args);",
      "const head = git('rev-parse', 'HEAD').toString().trim();",
      "if (!fs.readFileSync('value.js').equals(git('show', head + ':value.js'))) process.exit(10);",
      "if (git('config', '--get', 'remote.origin.url').includes('test-user')) process.exit(9);",
      "const output = { requirements: [{ id: 'r', statement: 'Return the value', sources: [{ sourceId: 'repo:README.md', anchor: 'L1' }], category: 'behavior', scope: 'API', classification: 'mandatory', dependencies: [], extraction: { harness: 'fixture', promptDigest: 'assigned-by-coordinator' } }], assessments: [{ requirementId: 'r', status: 'implemented', evidenceIds: ['e'], reasoning: 'code', gaps: [], confidence: 1 }], evidence: [{ id: 'e', kind: 'code', description: 'implementation', code: { commit: head, path: 'value.js', startLine: 1 } }], findings: [], inspectedPaths: ['value.js'], uninspected: [] };",
      "fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify(output));",
      "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
    ].join("\\n");
    await writeFile(harness, program, { mode: 0o700 });
    const config = {
      ...DEFAULT_CONFIG,
      review: { ...DEFAULT_CONFIG.review, categories: ["behavior"] },
      harness: { adapter: "codex", version: "1", executable: harness },
      inference: { provider: "openai", model: "fixture", auth: "api-key", credentialEnv: "REVIEWFN_SMOKE_AUTH" },
      context: [{ adapter: "repository-markdown", paths: ["README.md"] }],
    };
    await writeFile(join(fixture, ".devroll", "review", "config.json"), JSON.stringify(config));
    await writeFile(join(fixture, ".devroll", "review", "policy.json"), JSON.stringify({ ...DEFAULT_POLICY, requiredCategories: ["behavior"] }));
  `;
  git("init", "-q");
  review("help");
  review("init");
  await writeFile(join(cwd, "fixture-setup.mjs"), fixtureSource);
  run(process.execPath, ["fixture-setup.mjs", fixture], cwd, { env });

  await writeFile(join(fixture, "README.md"), "Return the value\n");
  await writeFile(join(fixture, "value.js"), "export const value = 1;\n");
  await writeFile(join(fixture, ".gitattributes"), "value.js filter=reviewfn-fixture text eol=crlf\n");
  git("remote", "add", "origin", "test-user@github.com:test-org/test-fixture.git");
  function commit(message) {
    git("add", ".");
    git("-c", "user.name=Devroll fixture", "-c", "user.email=devroll@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD").trim();
  }
  const base = commit("fixture");
  git("branch", "test-base", base);
  await writeFile(join(fixture, "value.js"), "export const value = 2;\n");
  const head = commit("change value");
  assert.equal(JSON.parse(review("preflight", "--base", base, "--head", head)).ok, true);

  const output = join(cwd, "output");
  const args = ["--base", "test-base", "--head", head, "--output", output];
  review(...args);
  assert(!existsSync(filterMarker), "The snapshot ran an inherited Git filter");
  const reportPath = join(output, "report.json");
  const readReport = async () => JSON.parse(await readFile(reportPath, "utf8"));
  const report = await readReport();
  assert.equal(report.change.targetBranch, "test-base");
  assert.equal(report.change.headCommit, head);
  assert.equal(report.verdict, "ready", JSON.stringify(report.coverageReasons));
  assert.equal(report.requirements.length, 1);
  assert(report.change.changedPaths.includes("value.js"));
  assert.match(review("render", "--input", reportPath), /Return the value/);

  await writeFile(join(output, "artifacts", "corrupt.json"), "{}");
  const failed = spawnSync(cli, ["review", ...args], { cwd: fixture, env, encoding: "utf8", timeout: 60_000 });
  if (failed.error) throw failed.error;
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /REVIEWFN_RETENTION_CLEANUP_FAILED/);
  assert.equal((await readReport()).verdict, "ready");

  const checkSource = `
    import assert from "node:assert/strict";
    import { GitSourceControlAdapter } from "@devroll/review/github";
    const source = new GitSourceControlAdapter();
    const [root, head] = process.argv.slice(1);
    assert(await source.pathExists(root, head, "value.js"));
    assert(!await source.pathExists(root, head, "absent.js"));
  `;
  run(process.execPath, ["--input-type=module", "--eval", checkSource, fixture, head], cwd, { env });
  assert(!existsSync(filterMarker), "A later Review command ran the inherited Git filter");
  run("git", ["cat-file", "--filters", `${head}:value.js`], fixture, { env });
  assert(existsSync(filterMarker), "The positive control must exercise the Git filter");
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await verifyReviewDocs();
  await withConsumerDirectory(async (directory) => {
    const ids = ["dev", "harness", "probe", "review", "tools", "cli"];
    const packs = await packFamily(directory, new Map(), ids);
    const cwd = await installConsumer(join(directory, "review"), packs);
    for (const id of ids) await verifyInstalledPackage(cwd, id);
    assert((await readFile(join(cwd, "node_modules", "@devroll", "review", "docker", "harness-codex", "Dockerfile"), "utf8")).length > 0);
    await consumerSmoke(cwd);
  });
  console.log("Review documentation, package and external Docker consumer verified.");
}
