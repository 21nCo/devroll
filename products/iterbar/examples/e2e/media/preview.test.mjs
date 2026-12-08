import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { test } from "node:test";
import { lockPath, reactExample, withPreview } from "./preview.mjs";

// Above the preview's own budgets: 60 s to start and 10 s to stop.
const posix = { skip: !["darwin", "linux"].includes(process.platform), timeout: 120_000 };
const preview = new URL("./preview.mjs", import.meta.url).href;
const page = "<!doctype html><title>example</title><p id=marker>from the copy</p>";

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A process's state letter: from /proc on Linux, from ps elsewhere ("Z" is a
// process that exited but was not reaped yet).
function processState(pid) {
  if (process.platform === "linux") {
    try {
      return /\) (\S)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))?.[1];
    } catch {
      return undefined;
    }
  }
  return spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim()[0];
}

// A minimal app for the React example's Vite: its sources, its own packages
// folder (for its lock) with the example's Vite linked into it, and a config,
// which `config` can make throw.
async function fixture(t, config = "export default {};") {
  const root = await mkdtemp(join(tmpdir(), "iterbar-preview-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const example = join(root, "example");
  const scratch = join(root, "scratch");
  await mkdir(example);
  await mkdir(scratch);
  await writeFile(join(example, "index.html"), page);
  await writeFile(join(example, "vite.config.ts"), config);
  await writeFile(join(example, "package.json"), '{ "type": "module" }\n');
  await mkdir(join(example, "node_modules"));
  await symlink(await realpath(join(reactExample, "node_modules", "vite")), join(example, "node_modules", "vite"), "dir");
  return { example, scratch, options: { example, scratch, log: () => {} } };
}

async function assertStopped(pid, scratch) {
  assert.equal(isRunning(pid), false, `the preview's process ${pid} must have exited`);
  assert.deepEqual(await readdir(scratch), []);
}

test("serves a copy of the app, then stops it and removes the copy", posix, async (t) => {
  const { scratch, options } = await fixture(t);
  let seen;
  const result = await withPreview(AbortSignal.timeout(50_000), async ({ url, root, pid }) => {
    seen = pid;
    assert.match(await (await fetch(url)).text(), /from the copy/);
    assert.equal(url.hostname, "127.0.0.1");
    assert.match(root, /iterbar-media-preview-[^/]+\/app$/);
    return "captured";
  }, options);
  assert.equal(result, "captured");
  await assertStopped(seen, scratch);
  // The lock is released: the next capture runs.
  await withPreview(AbortSignal.timeout(50_000), async () => {}, options);
});

test("stops the preview and removes the copy when the capture fails", posix, async (t) => {
  const { scratch, options } = await fixture(t);
  let seen;
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async ({ pid }) => {
    seen = pid;
    throw new Error("capture failed");
  }, options), /capture failed/);
  await assertStopped(seen, scratch);
});

test("reports a preview that fails to start, and leaves nothing behind", posix, async (t) => {
  const { scratch, options } = await fixture(t, 'throw new Error("broken config");');
  let ran = false;
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => { ran = true; }, options), /exited with 1[\s\S]*broken config/);
  assert.equal(ran, false);
  assert.deepEqual(await readdir(scratch), []);
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => {}, options), /broken config/, "the lock was released");
});

test("refuses a second capture of the same app while one runs, and leaves the first alone", posix, async (t) => {
  const { options } = await fixture(t);
  await withPreview(AbortSignal.timeout(50_000), async ({ url }) => {
    await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => {}, options), /Another media capture of .* is running \(process \d+\)/);
    assert.equal((await fetch(url)).status, 200);
  }, options);
});

test("leaves a preview already running from the app's own directory untouched", posix, async (t) => {
  const { example, options } = await fixture(t);
  const vite = join(example, "node_modules", "vite", "bin", "vite.js");
  const own = spawn(process.execPath, [vite, "--host", "127.0.0.1", "--port", "0", "--clearScreen", "false"], {
    cwd: example, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => own.kill("SIGKILL"));
  const lines = createInterface({ input: own.stdout });
  let origin;
  for await (const line of lines) {
    origin = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)?.[0];
    if (origin) break;
  }
  await withPreview(AbortSignal.timeout(50_000), async ({ url }) => assert.notEqual(url.href, origin), options);
  assert.equal(own.exitCode, null);
  assert.match(await (await fetch(origin)).text(), /from the copy/);
  own.kill("SIGTERM");
  await once(own, "exit");
});

for (const name of ["SIGINT", "SIGTERM", "SIGKILL"]) {
  const outright = name === "SIGKILL";
  test(outright ? "a capture killed outright still stops its preview" : `on ${name} stops the preview and removes the copy`, posix, async (t) => {
    const { scratch, options } = await fixture(t);
    // A capture that holds its preview until it is interrupted, as capture.mjs does.
    const script = `
      import { setTimeout as wait } from "node:timers/promises";
      import { withPreview } from ${JSON.stringify(preview)};
            const interruption = new AbortController();
      for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => interruption.abort(new Error(name)));
      try {
        await withPreview(interruption.signal, async ({ pid }) => {
          console.log(pid);
          await wait(60_000, undefined, { signal: interruption.signal });
        }, ${JSON.stringify(options).replace(/}$/, ", log: () => {} }")});
      } catch (error) {
        console.error(interruption.signal.reason?.message ?? error.message);
        process.exitCode = 3;
      }`;
    const capture = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => capture.kill("SIGKILL"));
    let errors = "";
    capture.stderr.on("data", (chunk) => { errors += chunk; });
    const [line] = await once(createInterface({ input: capture.stdout }), "line");
    const pid = Number(line);
    // The capture is still running: its preview and its copy are there.
    assert.equal(isRunning(pid), true);
    assert.equal((await readdir(scratch)).length, 1);
    capture.kill(name);
    const [code, signal] = await once(capture, "exit");
    if (outright) {
      // No cleanup ran, but the preview's Vite sees its stdin close and stops.
      assert.equal(signal, "SIGKILL");
      // Its process may linger as a zombie until something reaps it, which still means it exited.
      const exited = () => !isRunning(pid) || processState(pid) === "Z";
      for (let tries = 0; !exited() && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(exited(), true, `the preview's process ${pid} must have exited`);
      return;
    }
    assert.equal(code, 3, errors);
    assert.match(errors, new RegExp(name));
    await assertStopped(pid, scratch);
  });
}

test("asks for the app's dependencies when they are not installed", posix, async (t) => {
  const { example, scratch, options } = await fixture(t);
  await rm(join(example, "node_modules"), { recursive: true });
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => {}, options), /has no node_modules: install the workspace's dependencies first/);
  assert.deepEqual(await readdir(scratch), []);
});

test("names a capture that stopped without cleaning up", posix, async (t) => {
  const { example, scratch, options } = await fixture(t);
  // A capture killed outright leaves its lock behind; a finished process's id stands in for it.
  const gone = spawn(process.execPath, ["-e", ""]);
  await once(gone, "exit");
  const lock = lockPath(await realpath(example));
  await writeFile(lock, String(gone.pid));
  t.after(() => rm(lock, { force: true }));
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => {}, options), new RegExp(`stopped without cleaning up\\. Remove ${lock.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  // A lock without a process id (from before this capture wrote its own) is named too.
  await writeFile(lock, "");
  await assert.rejects(withPreview(AbortSignal.timeout(50_000), async () => {}, options), /stopped without cleaning up\. Remove /);
  assert.deepEqual(await readdir(scratch), []);
});
