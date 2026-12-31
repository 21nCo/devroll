import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const read = (file) => load(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const pullRequest = read("iterbar-browser.yml");
const macosWorkflow = read("iterbar-browser-macos.yml");
const nightly = read("iterbar-browser-nightly.yml");

test("pull requests and pushes to main run only the Ubuntu browser tests", () => {
  assert.deepEqual(pullRequest.on, { push: { branches: ["main"] }, pull_request: null });
  assert.deepEqual(Object.keys(pullRequest.jobs), ["chromium"]);
  const { chromium } = pullRequest.jobs;
  assert.equal(chromium.name, "Playwright Chromium (ubuntu-latest)");
  assert.equal(chromium["runs-on"], "ubuntu-latest");
  assert.equal(chromium.if, undefined);
});

test("the macOS check reports on pull requests and runs only in the merge queue", () => {
  assert.deepEqual(macosWorkflow.on, { pull_request: null, merge_group: { types: ["checks_requested"] } });
  assert.deepEqual(macosWorkflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(macosWorkflow.jobs), ["macos"]);
  const { macos } = macosWorkflow.jobs;
  assert.equal(macos.name, "Playwright Chromium (macos-latest)");
  assert.equal(macos.if, "github.event_name == 'merge_group'");
  assert.equal(macos["runs-on"], "macos-latest");
  assert.equal(macos["timeout-minutes"], 90);
  assert.deepEqual(macos.steps, nightly.jobs.macos.steps);
});

test("the nightly run tests macOS with the same steps, on a schedule or by hand", () => {
  assert.deepEqual(Object.keys(nightly.on), ["schedule", "workflow_dispatch"]);
  assert.match(nightly.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  const { macos } = nightly.jobs;
  assert.equal(macos.name, "Nightly Playwright Chromium (macos-latest)");
  assert.equal(macos["runs-on"], "macos-latest");
  assert.deepEqual(macos.steps.at(-1), { uses: "./.depot/actions/iterbar-browser-tests", with: { os: "macos-latest" } });
});

test("only the job that reports a night without a pass on main may write issues", () => {
  assert.deepEqual(nightly.permissions, { contents: "read" });
  assert.equal(nightly.jobs.macos.permissions, undefined);
  const { report } = nightly.jobs;
  assert.deepEqual(report.permissions, { issues: "write" });
  assert.equal(report.needs, "macos");
  assert.equal(report.if, "${{ always() && github.ref == 'refs/heads/main' && needs.macos.result != 'success' }}");
});

/** Runs the report step with a `gh` that lists `open` as the matching issues, and returns the calls that write. */
function report(open) {
  const dir = mkdtempSync(join(tmpdir(), "iterbar-nightly-"));
  try {
    const [step] = nightly.jobs.report.steps;
    const log = join(dir, "calls");
    writeFileSync(join(dir, "gh"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--paginate")) process.stdout.write(${JSON.stringify(open.map((number) => `${number}\n`).join(""))});
else require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
`);
    chmodSync(join(dir, "gh"), 0o755);
    execFileSync("bash", ["-e", "-c", step.run], {
      env: { PATH: [dir, process.env.PATH].join(delimiter), GITHUB_REPOSITORY: "example/repo", GITHUB_SHA: "abc123",
        TITLE: step.env.TITLE, ASSIGNEE: step.env.ASSIGNEE, RESULT: "cancelled", RUN_URL: "https://example.test/run" },
    });
    return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the first night without a pass opens an assigned issue", { skip: process.platform === "win32" }, () => {
  const [call, ...more] = report([]);
  assert.deepEqual(more, []);
  assert.equal(call[1], "repos/example/repo/issues");
  assert(call.includes(`title=${nightly.jobs.report.steps[0].env.TITLE}`));
  assert(call.includes("assignees[]=thyaravind"));
  assert(call.some((arg) => arg.startsWith("body=The nightly run of abc123 on main ended as cancelled: https://example.test/run\n\n")));
});

test("a later night comments on the open issue instead of opening another", { skip: process.platform === "win32" }, () => {
  assert.deepEqual(report([12, 7]), [["api", "repos/example/repo/issues/12/comments", "-f",
    "body=The nightly run of abc123 on main ended as cancelled: https://example.test/run", "--silent"]]);
});
