// Runs the required macOS browser tests on Depot CI when GitHub has no macOS runner for the job: it cancelled the job for
// that reason, or the job has been queued for 15 minutes.
//
//   node scripts/macos-depot-fallback.mjs <pull request> [--dry-run] [--again]
//
// It cancels GitHub's run if the job is still queued, starts .depot/workflows/iterbar-browser-macos.yml on the pull
// request's commit, waits for it, then re-runs the GitHub workflow, whose "Playwright Chromium (macos-latest)" job
// reports Depot's result for that commit. Interrupted? Run it again: it picks up the Depot run it started. --again
// starts a new Depot run after a failed one.
//
// It starts nothing unless the run fits both limits below. It needs `gh` and `depot` signed in, and a read-only Depot
// organization token in DEPOT_USAGE_TOKEN_FILE (default ~/.config/remote-check/depot-usage-token).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const REPOSITORY = "21nCo/devroll";
const DEPOT_ORGANIZATION = "g1lj9jmwqj"; // 21n, whose included minutes are checked
const GITHUB_WORKFLOW = "iterbar-browser.yml";
const MACOS_JOB = "Playwright Chromium (macos-latest)";
export const DEPOT_WORKFLOW = "iterbar-browser-macos.yml";
export const DEPOT_WORKFLOW_NAME = "Iterbar browser tests on Depot CI";

/** Depot's check on GitHub, which the GitHub workflow looks for. */
export const DEPOT_CHECK = `${DEPOT_WORKFLOW_NAME} / macOS`;

/** The most macOS minutes this workflow may use in a calendar month (UTC), Depot's billing period. */
export const MONTHLY_MACOS_MINUTES = 600;
/** The Depot job's timeout-minutes: the most one run can use. A run takes about 4. */
export const MAX_RUN_MINUTES = 15;
/** Depot CI minutes included in the plan each month; every Depot CI run in the organization uses them. */
export const INCLUDED_MINUTES = 20_000;
/** Included minutes one macOS minute uses: $0.08 against $0.006 (depot.dev/docs/ci/overview). */
export const INCLUDED_PER_MACOS_MINUTE = 0.08 / 0.006;
/** Included minutes kept free for other Depot CI runs that Depot's usage doesn't show yet. */
export const INCLUDED_MARGIN = 2_000;

/** How long GitHub's macOS job may wait for a runner before Depot takes over. */
export const MAX_QUEUED_MINUTES = 15;

const MAX_LISTED = 200;
const count = (value, what) => {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`Depot's usage has no readable ${what}`);
  return number;
};
const ACTIVE = (run) => !["finished", "failed", "cancelled"].includes(run.status);

/**
 * macOS minutes to count for the month. `usage` is Depot's `usage breakdown` by workflow and `runs` every run of this
 * workflow this month, each with its number of `attempts`. Usage counts attempts and arrives late, so each attempt it
 * doesn't cover yet counts as a full-length run.
 */
export function macosMinutes(usage, runs) {
  if (!Array.isArray(usage?.workflows) || usage.nextPageToken) throw new Error("Depot's usage by workflow is incomplete");
  if (runs.length >= MAX_LISTED) throw new Error("there are too many Depot runs this month to count");
  const rows = usage.workflows.filter((row) => row.repository === REPOSITORY && row.workflowName === DEPOT_WORKFLOW_NAME);
  const reported = rows.reduce((sum, row) => sum + count(row.elapsedSeconds, "elapsed time"), 0) / 60;
  const covered = rows.reduce((sum, row) => sum + count(row.attemptCount, "attempt count"), 0);
  const uncounted = Math.max(runs.reduce((sum, run) => sum + Math.max(run.attempts, 1), 0) - covered, runs.filter(ACTIVE).length);
  return reported + uncounted * MAX_RUN_MINUTES;
}

/** Why one more run may not start, or null. `period` is Depot's `usage current`. */
export function budgetProblem({ period, macos, now }) {
  const start = Date.parse(period?.periodStart), end = Date.parse(period?.periodEnd);
  if (!(start <= now && now < end)) return "Depot's usage is not for the current billing period";
  // Room for two runs, so two people starting one at the same moment still stay within the limit.
  if (macos + 2 * MAX_RUN_MINUTES > MONTHLY_MACOS_MINUTES) {
    return `the monthly limit of ${MONTHLY_MACOS_MINUTES} macOS minutes leaves no room for a run (${Math.ceil(macos)} counted)`;
  }
  const used = count(period.sandboxMinutes, "Depot CI minutes");
  const needed = Math.ceil(MAX_RUN_MINUTES * INCLUDED_PER_MACOS_MINUTE);
  if (used + needed + INCLUDED_MARGIN > INCLUDED_MINUTES) {
    return `the run could cost extra: ${used} of ${INCLUDED_MINUTES} included Depot CI minutes are used, and a run needs up to ${needed} with ${INCLUDED_MARGIN} kept free`;
  }
  return null;
}

/** Why the pull request doesn't qualify, or null. `behind` is how many commits its branch lacks from its base. */
export function pullRequestProblem(pr, behind) {
  if (pr.state !== "open") return "the pull request is not open";
  if (pr.head.repo?.full_name !== REPOSITORY) return "the pull request comes from a fork";
  if (behind !== 0) return "the branch is behind its base; update it first, which also starts a new GitHub run";
  return null;
}

/**
 * Whether GitHub's macOS job failed only because it reported a failed Depot run: it then ran on Ubuntu. With `depot`,
 * whether that run is the one it reported, not a newer one still to be reported.
 */
export const reportsDepot = (job, depot) => job?.conclusion === "failure" && job.labels.includes("ubuntu-latest") &&
  (!depot || depot.status === "failed" && Date.parse(depot.created_at) < Date.parse(job.started_at));

/** Why GitHub's macOS job doesn't call for the fallback, or null. */
export function jobProblem(job, annotations, now) {
  if (!job) return "GitHub has no macOS job for this commit";
  const unassigned = !job.runner_name && !job.steps?.length;
  // Also true once this script has cancelled the job, so an interrupted start can be continued.
  const waited = unassigned && job.labels.includes("macos-latest") &&
    (job.completed_at ? Date.parse(job.completed_at) : now) - Date.parse(job.created_at) >= MAX_QUEUED_MINUTES * 60_000;
  if (job.status === "queued") return waited ? null : `GitHub's macOS job hasn't been queued for ${MAX_QUEUED_MINUTES} minutes`;
  if (job.status !== "completed") return `GitHub's macOS job is ${job.status}`;
  const unserved = job.conclusion === "cancelled" && unassigned &&
    (waited || annotations.some(({ message }) => /not acquired by Runner of type hosted/i.test(message ?? "")));
  return unserved ? null : `GitHub's macOS job ended as ${job.conclusion}, not for lack of a runner`;
}

function call(command, args, env = process.env) {
  const result = spawnSync(command, args, { encoding: "utf8", env, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return result;
}

function json(command, args, env) {
  const result = call(command, args, env);
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

async function until(read) {
  for (let tries = 0; tries < 12; tries += 1) {
    const value = read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 5_000));
  }
  return null;
}

const github = (path) => json("gh", ["api", `repos/${REPOSITORY}/${path}`]);
const depotCi = (...args) => json("depot", ["ci", ...args, "--org", DEPOT_ORGANIZATION, "--output", "json"]);
const depotRuns = (...filter) => (depotCi("workflow", "list", "--repo", REPOSITORY, "--name", DEPOT_WORKFLOW_NAME,
  "-n", String(MAX_LISTED), ...filter) ?? []).filter(({ name }) => name === DEPOT_WORKFLOW_NAME);
const attemptsOf = (run) => depotCi("status", run.run_id).workflows.flatMap(({ jobs }) => jobs ?? [])
  .reduce((sum, job) => sum + (job.attempts?.length ?? 0), 0);

function readBudget(now = Date.now()) {
  const file = process.env.DEPOT_USAGE_TOKEN_FILE ?? join(homedir(), ".config/remote-check/depot-usage-token");
  const env = { ...process.env, DEPOT_TOKEN: readFileSync(file, "utf8").trim() };
  // The runs come first: one that ends between the reads is then counted twice, never missed.
  const listed = depotRuns().filter((run) => ACTIVE(run) || run.created_at >= new Date(now).toISOString().slice(0, 7))
    .map((run) => ({ ...run, attempts: attemptsOf(run) }));
  if (!call("depot", ["org", "list"], env).stdout.includes(`${DEPOT_ORGANIZATION},`)) {
    throw new Error("the Depot usage token can't be read as one of this organization");
  }
  const period = json("depot", ["usage", "current", "--output", "json"], env);
  const usage = json("depot", ["usage", "breakdown", "--product", "depot-ci", "--group-by", "workflow", "--repo", REPOSITORY,
    "--page-size", "500", "--output", "json"], env);
  const macos = macosMinutes(usage, listed);
  return { macos, period, problem: budgetProblem({ period, macos, now }) };
}

/**
 * Starts the Depot workflow on exactly `head`. Depot takes a branch or tag, and a branch can move, so this puts a tag of
 * its own on the commit until Depot has listed the run, which from then on keeps the commit.
 */
async function dispatch(head) {
  const ref = `refs/tags/macos-fallback-${head.slice(0, 12)}-${randomUUID()}`;
  const created = json("gh", ["api", `repos/${REPOSITORY}/git/refs`, "-f", `ref=${ref}`, "-f", `sha=${head}`]);
  try {
    if (created.object.sha !== head) throw new Error(`${ref} is not on ${head}`);
    const { run_id: id } = depotCi("dispatch", "--repo", REPOSITORY, "--workflow", DEPOT_WORKFLOW, "--ref", ref);
    if (!id) throw new Error("Depot did not name the run it started; check https://depot.dev for it");
    // A failed read here must not hide the run from the caller, which checks it and cancels it if it can't.
    await until(() => {
      try {
        return depotRuns().some((entry) => entry.run_id === id);
      } catch {
        return false;
      }
    });
    return { run_id: id, status: "queued" };
  } finally {
    const removed = call("gh", ["api", "-X", "DELETE", `repos/${REPOSITORY}/git/${ref}`]);
    if (removed.status !== 0) console.error(`Could not remove ${ref}; delete it by hand: ${removed.stderr.trim()}`);
  }
}

/** Cancels GitHub's run whose macOS `job` is queued, unless a runner has just taken the job. */
async function cancelQueued(run, job) {
  const taken = jobProblem(github(`actions/jobs/${job.id}`), [], Date.now());
  if (taken) throw new Error(taken);
  const cancelled = call("gh", ["run", "cancel", String(run.id), "--repo", REPOSITORY]);
  if (cancelled.status !== 0) throw new Error(`gh run cancel failed: ${cancelled.stderr.trim()}`);
  console.log(`Cancelled GitHub's run ${run.id}. If this script stops before Depot reports, run it again or re-run that run on GitHub.`);
  if (!await until(() => github(`actions/runs/${run.id}`).status === "completed")) throw new Error("GitHub is still cancelling its run");
}

async function main(args) {
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const [number, ...rest] = args.filter((arg) => !arg.startsWith("--"));
  if (!/^[1-9]\d*$/.test(number ?? "") || rest.length || [...flags].some((flag) => !["--dry-run", "--again"].includes(flag))) {
    throw new Error("usage: node scripts/macos-depot-fallback.mjs <pull request> [--dry-run] [--again]");
  }
  const pr = github(`pulls/${number}`);
  const head = pr.head.sha;
  const problem = pullRequestProblem(pr, github(`compare/${encodeURIComponent(pr.base.ref)}...${head}?per_page=1`).behind_by);
  if (problem) throw new Error(problem);
  // The dispatch runs the branch's copy of the Depot workflow, whose time limit the budget relies on.
  const workflowAt = (ref) => github(`contents/.depot/workflows/${DEPOT_WORKFLOW}?ref=${encodeURIComponent(ref)}`).sha;
  if (workflowAt(head) !== workflowAt(pr.base.ref)) throw new Error(`the branch changes ${DEPOT_WORKFLOW}; its macOS tests run on GitHub only`);
  const run = github(`actions/workflows/${GITHUB_WORKFLOW}/runs?event=pull_request&head_sha=${head}&per_page=100`).workflow_runs
    .find(({ pull_requests: pulls }) => pulls.some((pull) => pull.number === pr.number));
  if (!run) throw new Error("GitHub has no browser test run for this commit");
  // GitHub re-runs a run for 30 days and at most 50 times.
  if (Date.now() - Date.parse(run.created_at) > 29 * 86_400_000 || run.run_attempt > 50) {
    throw new Error("GitHub won't re-run this run again; push to start a new one");
  }
  const job = github(`actions/runs/${run.id}/jobs?per_page=100`).jobs.find(({ name }) => name === MACOS_JOB);
  const forCommit = () => depotRuns("--sha", head).filter((entry) => entry.head_sha === head && entry.trigger === "workflow_dispatch")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  let [depot] = forCommit();
  const again = flags.has("--again") && reportsDepot(job, depot);
  if (reportsDepot(job, depot)) {
    if (!again) throw new Error("the tests failed on Depot CI and GitHub reports it; --again runs them once more");
  } else if (!reportsDepot(job)) {
    const unserved = jobProblem(job, job?.conclusion === "cancelled" ? github(`check-runs/${job.id}/annotations`) : [], Date.now());
    if (unserved) throw new Error(unserved);
  }
  const queued = job.status === "queued";
  if (run.status !== "completed" && !queued) throw new Error("the GitHub run is still going; its re-run has to wait for it");

  const start = !depot || again || depot.status === "cancelled";
  const first = queued ? `cancel GitHub's run ${run.id} and ` : "";
  if (start) {
    const budget = readBudget();
    console.log(`Depot CI this month: ${Math.ceil(budget.macos)} of ${MONTHLY_MACOS_MINUTES} macOS minutes counted, ` +
      `${budget.period.sandboxMinutes} of ${INCLUDED_MINUTES} included minutes used.`);
    if (budget.problem) throw new Error(budget.problem);
    if (flags.has("--dry-run")) return console.log(`Would ${first}run the macOS tests on Depot CI for ${head}.`);
  } else if (flags.has("--dry-run")) {
    return console.log(`Would ${first}report Depot run ${depot.run_id} (${depot.status}) for ${head}.`);
  }
  if (queued) await cancelQueued(run, job);
  if (start) depot = await dispatch(head);

  if (ACTIVE(depot)) {
    // Someone else may have started a run since the reads above.
    const id = depot.run_id;
    let cancel;
    try {
      depot = await until(() => depotRuns().find((entry) => entry.run_id === id));
      if (!depot) cancel = "Depot doesn't list it";
      else if (depot.head_sha !== head) cancel = "it is for another commit";
      else if (readBudget().macos > MONTHLY_MACOS_MINUTES) cancel = "another run took the last of the monthly limit";
    } catch (error) {
      cancel = error.message;
    }
    if (cancel) {
      const cancelled = call("depot", ["ci", "cancel", id, "--org", DEPOT_ORGANIZATION]).status === 0;
      throw new Error(`Depot run ${id} was ${cancelled ? "cancelled" : "NOT cancelled, cancel it by hand"}: ${cancel}`);
    }
  }
  console.log(`Depot run ${depot.run_id}: waiting for it to end.`);
  const status = call("depot", ["ci", "status", depot.run_id, "--wait", "--org", DEPOT_ORGANIZATION, "--output", "json"]);
  const result = JSON.parse(status.stdout || "{}").status;
  if (result !== "finished" && result !== "failed") throw new Error(`Depot run ${depot.run_id} ended as ${result ?? "unknown"}; GitHub was not re-run`);
  const expected = result === "finished" ? ["success"] : ["failure", "timed_out"];
  const reported = await until(() => expected.includes(github(`commits/${head}/check-runs?check_name=${encodeURIComponent(DEPOT_CHECK)}&per_page=100`)
    .check_runs.filter((check) => check.app.slug === "depot-code-access" && Date.parse(check.started_at) >= Date.parse(depot.created_at)).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0]
    ?.conclusion));
  if (!reported) throw new Error(`Depot run ${depot.run_id} ended, but its check on GitHub is not ${expected[0]}; GitHub was not re-run`);
  // Re-running an old commit's run would cancel the run of a newer push.
  const live = github(`pulls/${number}`);
  if (live.state !== "open" || live.head.sha !== head) throw new Error("the pull request moved on; GitHub was not re-run");
  const rerun = call("gh", ["run", "rerun", String(run.id), "--repo", REPOSITORY]);
  if (rerun.status !== 0) throw new Error(`gh run rerun failed: ${rerun.stderr.trim()}`);
  console.log(`Depot run ${depot.run_id} ${result === "finished" ? "passed" : "failed"}. GitHub's run ${run.id} was re-run to report it.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
