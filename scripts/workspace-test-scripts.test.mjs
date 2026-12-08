// Verify runs `turbo run test` with tasks in parallel. Turbo builds every package once, before the tests that need it
// (turbo.json: test depends on build and ^build). A test script that rebuilds packages itself (for example
// `pnpm --filter <pkg>... build && vitest run`) would run `tsup --clean` on a dependency while another package's tests
// import its dist/, so those tests would fail at random. This check fails when a script Turbo runs for `test` starts a
// build. Browser test scripts (`test:browser`) run in their own workflows and may still build first.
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

/** A shell command that starts a build: a package manager or Turbo running a build script or task, or a build tool. */
export function startsBuild(script) {
  return script.split(/&&|\|\||[;|&\n]/).some((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    const runner = words.findIndex((word) => /^(?:pnpm|npm|yarn|bun|turbo|nx|lerna)$/.test(word));
    if (runner !== -1 && words.slice(runner + 1).some((word) => /^(?:[^\s#]*#)?build(?::\S*)?$/.test(word))) return true;
    return words.some((word) => /^(?:tsup|esbuild|rollup|webpack|svelte-package)$/.test(word)) ||
      (words.includes("vite") && words.includes("build")) ||
      (words.includes("tsc") && (words.includes("-b") || words.includes("--build")));
  });
}

test("no script Turbo runs for `test` starts a build", () => {
  const offenders = [];
  let checked = 0;
  for (const task of plannedTasks()) {
    if (task.task === "build" || task.command === "<NONEXISTENT>") continue;
    const { scripts = {} } = JSON.parse(readFileSync(resolve(root, task.directory, "package.json"), "utf8"));
    for (const name of [`pre${task.task}`, task.task, `post${task.task}`]) {
      if (typeof scripts[name] !== "string") continue;
      checked += 1;
      if (startsBuild(scripts[name])) offenders.push(`${task.package}#${name}: ${scripts[name]}`);
    }
  }
  assert.ok(checked > 0, "No test scripts were found in Turbo's plan");
  assert.deepEqual(offenders, [], "Move these builds into turbo.json (test depends on build and ^build)");
});

test("turbo.json builds a package and its dependencies before its tests", () => {
  const { tasks } = JSON.parse(readFileSync(resolve(root, "turbo.json"), "utf8"));
  assert.ok(tasks.test.dependsOn.includes("build") && tasks.test.dependsOn.includes("^build"));
  assert.ok(tasks.build.dependsOn.includes("^build"));
});

test("the build check recognises the scripts that used to race", () => {
  for (const script of [
    "pnpm --filter @iterbar/cli... build && vitest run",
    "pnpm --filter diffpanel-vscode... build && vitest run --passWithNoTests",
    "pnpm run build && vitest run",
    "npm run build:types; vitest run",
    "turbo run build --filter=@iterbar/core",
    "turbo run @iterbar/core#build",
    "tsup src/index.ts --clean && vitest run",
    "vite build && node --test",
    "tsc -b && vitest run",
  ]) assert.ok(startsBuild(script), script);
  for (const script of [
    "vitest run",
    "vitest run --passWithNoTests",
    "node scripts/brand-mark.mjs && vitest run",
    "node --test --test-concurrency=1 --test-timeout=10000 media/*.test.mjs",
    "pnpm exec vitest run --project build-output",
    "tsc --noEmit",
  ]) assert.ok(!startsBuild(script), script);
});
