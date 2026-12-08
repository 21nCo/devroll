// Verify runs `turbo run test` with tasks in parallel. Turbo builds every package once, before the tests that need it
// (turbo.json: test depends on build and ^build). A test script that rebuilds packages itself (for example
// `pnpm --filter <pkg>... build && vitest run`) would run `tsup --clean` on a dependency while another package's tests
// import its dist/, so those tests would fail at random. This check fails unless every script Turbo runs for `test` uses
// only commands known to start no build. Browser test scripts (`test:browser`) run in their own workflows and may still build first.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

/** The task ids, folders and scripts `turbo run test` would run, from Turbo's own plan (nothing is executed). */
function plannedTasks() {
  const plan = JSON.parse(
    execFileSync(process.execPath, [resolve(root, "node_modules/turbo/bin/turbo"), "run", "test", "--dry=json"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  assert.ok(Array.isArray(plan.tasks) && plan.tasks.length > 0, "Turbo returned no tasks for `turbo run test`");
  return plan.tasks;
}

/**
 * The commands a script Turbo runs for `test` may use, joined by `&&`. Each is a test runner, or a step known to write
 * only its own package's sources, never a build. A script is checked against this list rather than searched for builds,
 * so quoting, shell syntax or a package manager running another script cannot hide one. To add a command, check that
 * it starts no build, in this package or any other, and add it here.
 */
const ALLOWED_COMMANDS = [
  /^vitest run(?: --passWithNoTests)?$/,
  // Writes the bar's src/brand-mark.ts (git-ignored), atomically; the bar's build runs it too.
  /^node scripts\/brand-mark\.mjs$/,
  // The media capture's unit tests in @iterbar/examples-e2e; exactly this command, since node --test runs any file it names.
  /^node --test --test-concurrency=1 --test-timeout=\d+ media\/\*\.test\.mjs$/,
];

/** The parts of `script` that are not an allowed command; empty when the script may run in parallel with other tests. */
export function disallowedCommands(script) {
  // Each command may hold only these characters, so no other shell syntax (quotes, ;, |, &, $, newlines) can hide one.
  return script.split(" && ").filter((command) =>
    !/^[\w @./*=-]+$/.test(command) || !ALLOWED_COMMANDS.some((allowed) => allowed.test(command)));
}

test("every script Turbo runs for `test` uses only commands that start no build", () => {
  const offenders = [];
  let checked = 0;
  for (const task of plannedTasks()) {
    if (task.task === "build" || task.command === "<NONEXISTENT>") continue;
    const { scripts = {} } = JSON.parse(readFileSync(resolve(root, task.directory, "package.json"), "utf8"));
    for (const name of [`pre${task.task}`, task.task, `post${task.task}`]) {
      if (typeof scripts[name] !== "string") continue;
      checked += 1;
      for (const command of disallowedCommands(scripts[name])) offenders.push(`${task.package}#${name}: ${command}`);
    }
  }
  assert.ok(checked > 0, "No test scripts were found in Turbo's plan");
  assert.deepEqual(offenders, [], "Move any build into turbo.json (test depends on build and ^build); if a command builds nothing, add it to ALLOWED_COMMANDS");
});

test("turbo.json builds a package and its dependencies before its tests", () => {
  const { tasks } = JSON.parse(readFileSync(resolve(root, "turbo.json"), "utf8"));
  assert.ok(tasks.test.dependsOn.includes("build") && tasks.test.dependsOn.includes("^build"));
  assert.ok(tasks.build.dependsOn.includes("^build"));
});

test("the check refuses the scripts that used to race and anything it cannot read", () => {
  for (const script of [
    "pnpm --filter @iterbar/cli... build && vitest run",
    "pnpm --filter diffpanel-vscode... build && vitest run --passWithNoTests",
    'pnpm --filter "@iterbar/cli..." "build" && vitest run',
    "turbo build --filter=@iterbar/core && vitest run",
    "pnpm turbo build",
    "pnpm -r --workspace-concurrency 1 run build",
    "pnpm run test:browser",
    "pnpm exec vitest run",
    "tsup src/index.ts --clean && vitest run",
    "vitest run; pnpm build",
    "vitest run & pnpm build",
    "vitest run || pnpm build",
    "vitest run $(pnpm build)",
    "vitest run\npnpm build",
    "node scripts/other.mjs && vitest run",
    "CI=1 vitest run",
    "node --test esbuild.mjs",
    "node --test --watch media/*.test.mjs",
    "node --test --test-timeout=10000 esbuild.mjs",
  ]) assert.notDeepEqual(disallowedCommands(script), [], script);
  for (const script of [
    "vitest run",
    "vitest run --passWithNoTests",
    "node scripts/brand-mark.mjs && vitest run",
    "node --test --test-concurrency=1 --test-timeout=10000 media/*.test.mjs",
  ]) assert.deepEqual(disallowedCommands(script), [], script);
});
