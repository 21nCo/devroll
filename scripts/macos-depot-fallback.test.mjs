import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  DEPOT_CHECK, DEPOT_WORKFLOW, DEPOT_WORKFLOW_NAME, INCLUDED_MARGIN, INCLUDED_MINUTES, MAX_RUN_MINUTES, MONTHLY_MACOS_MINUTES,
  budgetProblem, jobProblem, macosMinutes, pullRequestProblem, reportsDepot,
} from "./macos-depot-fallback.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const row = (minutes, attempts, extra = {}) => ({ repository: "21nCo/devroll", workflowName: DEPOT_WORKFLOW_NAME,
  elapsedSeconds: minutes * 60, attemptCount: String(attempts), ...extra });
const ended = (length) => Array.from({ length }, () => ({ status: "finished", attempts: 1 }));
const now = Date.parse("2026-12-23T00:00:00Z");
const period = (sandboxMinutes, extra = {}) => ({ periodStart: "2026-12-01T00:00:00Z", periodEnd: "2027-01-01T00:00:00Z",
  sandboxMinutes: String(sandboxMinutes), ...extra });

test("only this workflow's runs count, and one Depot hasn't reported counts in full", () => {
  const usage = { workflows: [row(20, 2), row(500, 9, { workflowName: "Verify" }), row(500, 9, { repository: "21nCo/other" })], nextPageToken: "" };
  assert.equal(macosMinutes(usage, ended(2)), 20);
  assert.equal(macosMinutes(usage, ended(3)), 20 + MAX_RUN_MINUTES);
  assert.equal(macosMinutes({ workflows: [] }, [{ status: "queued", attempts: 0 }]), MAX_RUN_MINUTES);
  // A retried run has two reported attempts, which must not hide another run.
  for (const status of ["finished", "running"]) {
    assert.equal(macosMinutes(usage, [{ status: "finished", attempts: 2 }, { status, attempts: 1 }]), 20 + MAX_RUN_MINUTES);
  }
});

test("usage that can't be read in full stops the run", () => {
  assert.throws(() => macosMinutes({}, []), /incomplete/);
  assert.throws(() => macosMinutes({ workflows: [], nextPageToken: "more" }, []), /incomplete/);
  assert.throws(() => macosMinutes({ workflows: [row(1, 1, { elapsedSeconds: undefined })] }, []), /elapsed time/);
  assert.throws(() => macosMinutes({ workflows: [] }, ended(200)), /too many/);
  assert.throws(() => budgetProblem({ period: period("?"), macos: 0, now }), /Depot CI minutes/);
});

test("a run starts only when two of the longest length fit the monthly limit", () => {
  assert.equal(budgetProblem({ period: period(0), macos: MONTHLY_MACOS_MINUTES - 2 * MAX_RUN_MINUTES, now }), null);
  assert.match(budgetProblem({ period: period(0), macos: MONTHLY_MACOS_MINUTES - 2 * MAX_RUN_MINUTES + 0.1, now }), /monthly limit of 600/);
});

test("a run starts only when the included minutes cover it", () => {
  const most = INCLUDED_MINUTES - INCLUDED_MARGIN - 200; // 15 macOS minutes at 13.3 included minutes each
  assert.equal(budgetProblem({ period: period(most), macos: 0, now }), null);
  assert.match(budgetProblem({ period: period(most + 1), macos: 0, now }), /could cost extra/);
  assert.match(budgetProblem({ period: period(0, { periodEnd: "2026-12-22T00:00:00Z" }), macos: 0, now }), /billing period/);
  assert.match(budgetProblem({ period: {}, macos: 0, now }), /billing period/);
});

test("only a macOS job GitHub never gave a runner qualifies", () => {
  const job = { status: "completed", conclusion: "cancelled", runner_name: "", steps: [], labels: ["macos-latest"],
    created_at: "2026-12-22T09:00:00Z", completed_at: "2026-12-22T09:05:00Z" };
  const capacity = [{ message: "The job was not acquired by Runner of type hosted even after multiple attempts" }];
  assert.equal(jobProblem(job, capacity), null);
  assert.match(jobProblem(job, []), /not for lack of a runner/); // replaced by a newer push
  assert.match(jobProblem({ ...job, conclusion: "failure" }, capacity), /ended as failure/);
  assert.match(jobProblem({ ...job, runner_name: "GitHub Actions 1" }, capacity), /not for lack/);
  assert.match(jobProblem(undefined, []), /no macOS job/);
});

test("a macOS job qualifies after 15 minutes in GitHub's queue, and still does once it is cancelled", () => {
  const job = { status: "queued", conclusion: null, runner_name: null, steps: [], labels: ["macos-latest"],
    created_at: "2026-12-22T09:00:00Z", completed_at: null };
  const at = (time) => Date.parse(`2026-12-22T${time}Z`);
  assert.equal(jobProblem(job, [], at("09:15:00")), null);
  assert.match(jobProblem(job, [], at("09:14:59")), /hasn't been queued for 15 minutes/);
  assert.match(jobProblem({ ...job, labels: ["ubuntu-latest"] }, [], at("09:30:00")), /hasn't been queued/); // reports Depot
  assert.match(jobProblem({ ...job, status: "in_progress", runner_name: "GitHub Actions 1" }, [], at("09:30:00")), /in_progress/);
  const cancelled = { ...job, status: "completed", conclusion: "cancelled", completed_at: "2026-12-22T09:16:00Z" };
  assert.equal(jobProblem(cancelled, [], at("10:00:00")), null);
  assert.match(jobProblem({ ...cancelled, completed_at: "2026-12-22T09:10:00Z" }, [], at("10:00:00")), /not for lack/);
  assert.match(jobProblem({ ...cancelled, runner_name: "GitHub Actions 1", steps: [{}] }, [], at("10:00:00")), /not for lack/);
});

test("GitHub reporting a Depot failure is told apart from a failure on GitHub's own macOS runner", () => {
  assert(reportsDepot({ conclusion: "failure", labels: ["ubuntu-latest"] }));
  assert(!reportsDepot({ conclusion: "failure", labels: ["macos-latest"] }));
  assert(!reportsDepot({ conclusion: "cancelled", labels: ["ubuntu-latest"] }));
  assert(!reportsDepot(undefined));
  const job = { conclusion: "failure", labels: ["ubuntu-latest"], started_at: "2026-12-23T01:00:00Z" };
  assert(reportsDepot(job, { status: "failed", created_at: "2026-12-23T00:50:00Z" }));
  assert(!reportsDepot(job, { status: "failed", created_at: "2026-12-23T01:10:00Z" })); // newer, still to be reported
  assert(!reportsDepot(job, { status: "running", created_at: "2026-12-23T01:10:00Z" }));
});

test("only an open, up-to-date pull request from this repository qualifies", () => {
  const pr = { state: "open", head: { repo: { full_name: "21nCo/devroll" } } };
  assert.equal(pullRequestProblem(pr, 0), null);
  assert.match(pullRequestProblem(pr, 1), /behind/);
  assert.match(pullRequestProblem(pr, undefined), /behind/);
  assert.match(pullRequestProblem({ ...pr, state: "closed" }, 0), /not open/);
  assert.match(pullRequestProblem({ ...pr, head: { repo: null } }, 0), /fork/);
});

test("GitHub and Depot CI run the same steps under the names the fallback looks for", async () => {
  const github = await read(".github/workflows/iterbar-browser.yml");
  const depot = await read(`.depot/workflows/${DEPOT_WORKFLOW}`);
  for (const workflow of [github, depot]) assert.match(workflow, /uses: \.\/\.depot\/actions\/iterbar-browser-tests\n/);
  assert.match(github, /^ {4}name: Playwright Chromium \(\$\{\{ matrix\.os \}\}\)$/m);
  assert.match(github, /'\["ubuntu-latest","macos-latest"\]'/);
  assert(github.includes(`CHECK_NAME: ${DEPOT_CHECK}\n`));
  assert.match(depot, new RegExp(`^name: ${DEPOT_WORKFLOW_NAME}$`, "m"));
  // A trial with a local patch must not report the name the fallback looks for.
  assert(depot.includes("name: ${{ github.event_name == 'workflow_dispatch' && 'macOS' || 'macOS (local trial)' }}\n"));
  assert.match(depot, new RegExp(`^ {4}timeout-minutes: ${MAX_RUN_MINUTES} `, "m"));
  assert.match(depot, /^on:\n {2}workflow_dispatch:\n\n/m); // nothing but the script's checks may start it
});
