import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { load } from "js-yaml";

const read = (file) => load(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const verify = read("verify.yml");
const pullRequest = read("iterbar-browser.yml");
const queue = read("iterbar-browser-queue.yml");
const mergeGroup = { types: ["checks_requested"] };

// A required check that doesn't report on the queue's commit keeps every pull request from landing.
test("the workspace check reports on every pull request and on every queue commit", () => {
  assert.deepEqual(verify.on, { push: { branches: ["main"] }, pull_request: null, merge_group: mergeGroup });
  const { workspace } = verify.jobs;
  assert.equal(workspace.name, undefined); // the check is named after the job's key
  assert.equal(workspace.if, undefined);
  assert.equal(workspace.needs, undefined);
});

test("queue entries never share a concurrency group", () => {
  // A queue run has no pull request number, and its ref names the pull request and the commit it is built on.
  assert.equal(verify.concurrency.group, "verify-${{ github.event.pull_request.number || github.ref }}");
  assert.equal(queue.concurrency, undefined);
});

test("the queue runs the pull request's Ubuntu browser tests under the same check name", () => {
  assert.deepEqual(queue.on, { merge_group: mergeGroup });
  assert.deepEqual(Object.keys(queue.jobs), ["chromium"]);
  const job = queue.jobs.chromium;
  assert.deepEqual(job, pullRequest.jobs.chromium);
  assert.equal(job.if, undefined);
});
