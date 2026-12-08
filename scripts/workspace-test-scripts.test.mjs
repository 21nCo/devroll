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

/** A script's commands, each as its shell words: split at unquoted `&&`, `||`, `;`, `|`, `&` and newlines, quotes removed. */
export function shellCommands(script) {
  const commands = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index];
    if (char === "'" || char === '"') {
      const close = script.indexOf(char, index + 1);
      const end = close === -1 ? script.length : close;
      word = (word ?? "") + script.slice(index + 1, end).replace(char === '"' ? /\\(["\\$`])/g : /$^/, "$1");
      index = end;
    } else if (char === "\\" && index + 1 < script.length) {
      word = (word ?? "") + script[++index];
    } else if (/[\s]/.test(char) && char !== "\n") {
      endWord();
    } else if (/[;&|\n]/.test(char)) {
      endCommand();
    } else {
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
}

const BUILD_NAME = /^(?:[^#]*#)?build(?::\S*)?$/;
const BUILD_TOOLS = new Set(["tsup", "esbuild", "rollup", "webpack", "svelte-package"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
/** Package manager and Turbo options that take the next word as their value. */
const VALUE_OPTIONS = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "-w", "--workspace", "--concurrency", "--cache-dir"]);

/** The words after the options at `from`: skips `--x`, `-x` and the value of an option in VALUE_OPTIONS. */
function operands(words, from) {
  const result = [];
  for (let index = from; index < words.length; index += 1) {
    if (words[index] === "--") return [...result, ...words.slice(index + 1)];
    if (!words[index].startsWith("-")) result.push(words[index]);
    else if (VALUE_OPTIONS.has(words[index])) index += 1;
  }
  return result;
}

/**
 * Whether a package script starts a build: a build tool, a package manager or Turbo running a build script or task, or
 * a package manager running another script of the same package (`scripts`) that does. `seen` stops a cycle.
 */
export function startsBuild(script, scripts = {}, seen = new Set()) {
  return shellCommands(script).some((words) => commandBuilds(words, scripts, seen));
}

function commandBuilds(words, scripts, seen) {
  let start = 0;
  if (words[start] === "env") start += 1;
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start])) start += 1;
  const [command, ...rest] = words.slice(start);
  if (command === undefined) return false;
  const tool = command.split("/").at(-1);
  if (BUILD_TOOLS.has(tool)) return true;
  if (tool === "vite") return operands(rest, 0)[0] === "build";
  if (tool === "tsc") return rest.includes("-b") || rest.includes("--build");
  if (tool === "npx") return commandBuilds(operands(rest, 0), scripts, seen);
  if (tool === "turbo" || tool === "nx" || tool === "lerna") return operands(rest, 0).slice(1).some((task) => BUILD_NAME.test(task));
  if (!PACKAGE_MANAGERS.has(tool)) return false;
  const [subcommand, ...args] = operands(rest, 0);
  if (subcommand === undefined) return false;
  // `pnpm exec <command>` and the like run their own command, whose arguments are its own (`vitest run -t build`).
  if (["exec", "dlx", "x"].includes(subcommand)) {
    const index = rest.indexOf(subcommand);
    return commandBuilds(rest.slice(index + 1).filter((word, at, all) => at > 0 || word !== "--"), scripts, seen);
  }
  const name = subcommand === "run" || subcommand === "run-script" ? args[0] : subcommand;
  if (name === undefined) return false;
  if (BUILD_NAME.test(name)) return true;
  if (typeof scripts[name] !== "string" || seen.has(name)) return false;
  seen.add(name);
  return [`pre${name}`, name, `post${name}`].some((hook) => typeof scripts[hook] === "string" && startsBuild(scripts[hook], scripts, seen));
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
      if (startsBuild(scripts[name], scripts, new Set([name]))) offenders.push(`${task.package}#${name}: ${scripts[name]}`);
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
    'pnpm --filter "@iterbar/cli..." "build" && vitest run',
    "pnpm --filter '@iterbar/cli...' run 'build' && vitest run",
    "CI=1 npx tsup src/index.ts",
    "pnpm exec turbo run build",
    "pnpm run test:browser",
  ]) assert.ok(startsBuild(script, { "test:browser": "pnpm --filter @iterbar/bar... build && playwright test" }), script);
  for (const script of [
    "vitest run",
    "vitest run --passWithNoTests",
    "node scripts/brand-mark.mjs && vitest run",
    "node --test --test-concurrency=1 --test-timeout=10000 media/*.test.mjs",
    "pnpm exec vitest run --project build-output",
    "tsc --noEmit",
    "pnpm exec vitest run -t build",
    "pnpm vitest run --project build",
    'node scripts/print.mjs "a && pnpm build"',
    "pnpm run loop",
  ]) assert.ok(!startsBuild(script, { loop: "pnpm run loop && vitest run" }), script);
});
