import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const turbo = resolve(root, "node_modules/turbo/bin/turbo");
const packageName = /^(?!.*\.\.\.)(?:@[\w-]+\/)?[\w-][\w.-]*$/;
const taskName = /^[\w][\w:-]*$/;
const buildTask = /^build(?::|$)/;
const missingScript = "<NONEXISTENT>";

function planTurbo(args, cwd) {
  // Always use the installed planner. Script text never reaches a shell.
  return JSON.parse(execFileSync(process.execPath, [turbo, "run", ...args, "--dry=json"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  }));
}

function turboArguments(words) {
  const start = words[0] === "pnpm" && words[1] === "exec" ? 2 : 0;
  if (words[start] !== "turbo" || words[start + 1] !== "run") return undefined;

  const args = words.slice(start + 2);
  let hasTask = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (word === "--force" || word === "--only") continue;
    if (word === "--filter" || word === "-F" || word.startsWith("--filter=")) {
      const selector = word.startsWith("--filter=") ? word.slice("--filter=".length) : args[++index];
      if (!selector || !packageName.test(selector)) return undefined;
      continue;
    }
    const parts = word.split("#");
    if (parts.length > 2 || !taskName.test(parts.at(-1)) ||
        (parts.length === 2 && parts[0] !== "//" && !packageName.test(parts[0]))) return undefined;
    hasTask = true;
  }
  return hasTask ? args : undefined;
}

function validatedTasks(plan, workspaceRoot) {
  assert.ok(plan?.version === "1" && Array.isArray(plan.tasks) && plan.tasks.length > 0,
    "Expected a nonempty Turbo dry plan (version 1)");
  const seen = new Set();
  for (const task of plan.tasks) {
    assert.ok(task && typeof task.package === "string" && typeof task.task === "string" &&
      taskName.test(task.task) && (task.package === "//" || packageName.test(task.package)) &&
      task.taskId === `${task.package}#${task.task}` && !seen.has(task.taskId) &&
      typeof task.directory === "string" && typeof task.command === "string" && task.command.length > 0,
    "Invalid or duplicate task in Turbo dry plan");
    const directory = relative(workspaceRoot, resolve(workspaceRoot, task.directory));
    assert.ok(!isAbsolute(task.directory) && !isAbsolute(directory) &&
      directory !== ".." && !directory.startsWith(`..${sep}`) && (directory === "") === (task.package === "//"),
    `Invalid directory for ${task.taskId} in Turbo dry plan`);
    seen.add(task.taskId);
  }
  return plan.tasks;
}

function checkTestGraph(workspaceRoot, planner = planTurbo) {
  const active = new Set();
  const checked = new Set();
  let nestedPlans = 0;

  function inspectPlan(args, cwd, nested = false) {
    const tasks = validatedTasks(planner(args, cwd), workspaceRoot)
      .filter(({ command }) => command !== missingScript);
    for (const task of tasks) {
      if (buildTask.test(task.task)) {
        assert.ok(!nested, `Nested Turbo command schedules ${task.taskId}. Move builds to the Verify Turbo task graph.`);
        continue;
      }

      const { taskId } = task;
      assert.ok(!active.has(taskId), `Recursive Turbo delegation to ${taskId}`);
      const key = JSON.stringify([taskId, task.directory, task.command, nested]);
      if (checked.has(key)) continue;
      active.add(taskId);

      const taskDirectory = resolve(workspaceRoot, task.directory);
      // pnpm runs matching lifecycle hooks around each scheduled package script.
      const manifest = JSON.parse(readFileSync(resolve(taskDirectory, "package.json"), "utf8"));
      assert.ok(task.package === "//" || manifest.name === task.package, `Workspace mismatch for ${taskId}`);
      const { scripts } = manifest;
      assert.equal(scripts?.[task.task], task.command, `Manifest script mismatch for ${taskId}`);
      for (const name of [`pre${task.task}`, task.task, `post${task.task}`]) {
        if (scripts?.[name]) inspectScript(scripts[name], task, name, taskDirectory, nested);
      }

      active.delete(taskId);
      checked.add(key);
    }
  }

  function inspectScript(source, task, name, cwd, nested) {
    const label = `${task.package}#${name}: ${source}`;
    const unsupported = `Unsupported Verify test command in ${label}. Use literal test commands and put build dependencies in the Verify Turbo task graph.`;
    assert.ok(typeof source === "string" && !/[^\t A-Za-z0-9_@./#:=&-]/.test(source), unsupported);

    for (const part of source.split("&&")) {
      const words = part.trim().split(/[ \t]+/);
      // Only the literal CI=1 assignment is permitted, including through env.
      const prefix = words[0] === "env" ? (words[1] === "--" ? 2 : 1) : 0;
      const command = words[prefix] === "CI=1" ? words.slice(prefix + 1) : words;
      const literal = command.join(" ");
      if (literal === "vitest run" || literal === "vitest run --passWithNoTests" ||
          (nested && literal === "tsc --noEmit") ||
          (task.package === "@iterbar/bar" && literal === "node scripts/brand-mark.mjs")) continue;

      const args = turboArguments(command);
      assert.ok(args, unsupported);
      nestedPlans += 1;
      assert.ok(nestedPlans <= 16, `Too many nested Turbo plans in the Verify test graph at ${label}`);
      try {
        inspectPlan(args, cwd, true);
      } catch (error) {
        throw new Error(`Verify test command in ${label} failed planning or inspection: ${error.message}`, { cause: error });
      }
    }
  }

  inspectPlan(["test"], workspaceRoot);
}

test("Verify's Turbo test graph leaves builds to its scheduled prerequisites", () => {
  checkTestGraph(root);
});

test("the literal grammar rejects commands outside the Verify test graph contract", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "roll31-literals-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const command of [
    "pnpm --filter @iterbar/cli... build",
    "pnpm --filter @diffpanel/cli... build",
    "pnpm --filter diffpanel-vscode... build",
    "env CI=1 pnpm --filter @iterbar/cli... build",
    "env -- CI=1 pnpm --filter @iterbar/cli... build",
    "env -S CI=1 vitest run",
    "env PATH=other vitest run",
    "CI=0 vitest run",
    "pnpm run test:setup",
    "node scripts/other.mjs",
    "(vitest run)",
    "vitest run; pnpm build",
    "vitest run\npnpm build",
    "vitest run >log",
    "vitest run &&",
    "vitest run $(pnpm build)",
    "turbo run typecheck --filter=@iterbar/vite...",
    "turbo run typecheck --filter",
    "turbo run typecheck -- --only",
    "turbo run typecheck --dry=false",
  ]) {
    const task = {
      package: "//", task: "test", taskId: "//#test", directory: "", command,
    };
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ scripts: { test: command } }));
    assert.throws(() => checkTestGraph(fixture, (args) => {
      assert.deepEqual(args, ["test"]);
      return { version: "1", tasks: [task] };
    }), /Unsupported Verify test command/, command);
  }
});

test("the dry planner preserves Turbo selections and never runs fixture commands", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "roll31-planner-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const core = "@iterbar/core";
  const vite = "@iterbar/vite";
  const bar = "@iterbar/bar";
  const neverRun = "node scripts/must-not-run.mjs";

  function write(path, content) {
    path = join(fixture, path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  function manifest(path, name, scripts) {
    write(path, JSON.stringify({ name, private: true, packageManager: "pnpm@11.16.0", scripts }));
  }
  manifest("package.json", "fixture", { test: "turbo run test && pnpm test:release" });
  manifest("packages/core/package.json", core, { test: "vitest run", typecheck: "tsc --noEmit", build: neverRun });
  manifest("packages/bar/package.json", bar, { test: "node scripts/brand-mark.mjs && vitest run" });
  manifest("packages/editor/package.json", "diffpanel-vscode", { test: "vitest run --passWithNoTests" });
  write("pnpm-workspace.yaml", "packages: [packages/*]\n");
  write("pnpm-lock.yaml", "lockfileVersion: 9.0\nimporters:\n  .: {}\n  packages/core: {}\n  packages/bar: {}\n  packages/editor: {}\n  packages/vite: {}\n");
  write("turbo.json", JSON.stringify({
    tasks: {
      test: { dependsOn: ["build", "^build", "setup"] },
      build: {},
      setup: {},
      typecheck: {},
      [`${vite}#typecheck`]: { dependsOn: [`${core}#build`] },
    },
  }));

  function check(command, hooks = {}) {
    manifest("packages/vite/package.json", vite, {
      test: command,
      typecheck: "tsc --noEmit",
      "test:browser": neverRun,
      ...hooks,
    });
    checkTestGraph(fixture);
  }
  for (const command of [
    "CI=1 vitest run && env CI=1 vitest run && env -- CI=1 vitest run",
    `turbo run typecheck --filter=${core} --force && vitest run`,
    `env CI=1 pnpm exec turbo run typecheck --filter ${core}`,
    `turbo run typecheck -F ${core}`,
    `turbo run ${core}#typecheck`,
    `turbo run typecheck --filter=${vite} --only`,
    `turbo run build --filter=${vite} --only`,
  ]) assert.doesNotThrow(() => check(command), command);

  for (const command of [
    `turbo run typecheck --filter=${vite}`,
    "turbo run typecheck",
    `turbo run build --filter=${core} --only`,
  ]) assert.throws(() => check(command), /Nested Turbo command schedules @iterbar\/core#build/, command);

  assert.throws(() => check("turbo run typecheck --filter=absent-package"), /failed planning or inspection/);
  assert.throws(() => check("turbo run test --only"), /Recursive Turbo delegation/);
  assert.throws(() => check("vitest run", { pretest: neverRun }), /Unsupported Verify test command in @iterbar\/vite#pretest/);
  assert.throws(() => check("vitest run", { setup: neverRun }), /Unsupported Verify test command in @iterbar\/vite#setup/);
});

test("invalid planner data cannot pass the Verify guard", () => {
  const task = { taskId: "pkg#test", package: "pkg", task: "test", directory: "packages/pkg", command: "vitest run" };
  for (const plan of [
    null,
    { version: "2", tasks: [task] },
    { version: "1", tasks: [] },
    { version: "1", tasks: [task, task] },
    { version: "1", tasks: [{ ...task, taskId: "pkg#bogus" }] },
    { version: "1", tasks: [{ ...task, directory: "../outside" }] },
    { version: "1", tasks: [{ ...task, command: null }] },
  ]) assert.throws(() => validatedTasks(plan, root), /Turbo dry plan/);
});
