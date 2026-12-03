import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childExit, stopVite } from "./processes.mjs";
import { mediaNames, runCapture, signalExitCodes } from "./runner.mjs";

async function setup(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "iterbar-media-test-"));
  t.after(() => rm(directory, { recursive: true }));
  return { directory, example: directory, scratchParent: directory, outputDirectory: join(directory, "media") };
}

async function writeMedia(stage) {
  await Promise.all(mediaNames.map((name) => writeFile(join(stage, name), name)));
}

test("publishes the complete batch after the capture closes and the app is removed", async (t) => {
  const paths = await setup(t);
  await runCapture({
    ...paths,
    capture: async ({ appRoot, stage }) => {
      await mkdir(join(appRoot, ".iterbar"));
      await writeMedia(stage);
      await assert.rejects(readdir(paths.outputDirectory), { code: "ENOENT" });
    },
  });
  assert.deepEqual(await readdir(paths.directory), ["media"]);
  assert.deepEqual((await readdir(paths.outputDirectory)).sort(), [...mediaNames].sort());
  assert.equal((await stat(paths.outputDirectory)).mode & 0o777, 0o777 & ~process.umask());
});

test("removes partial output and the store when capture fails", async (t) => {
  const paths = await setup(t);
  await assert.rejects(runCapture({
    ...paths,
    capture: async ({ appRoot, stage }) => {
      await mkdir(join(appRoot, ".iterbar"));
      await writeFile(join(stage, mediaNames[0]), "partial");
      throw new Error("test capture failed");
    },
  }), /test capture failed/);
  assert.deepEqual(await readdir(paths.directory), []);
});

test("rejects an incomplete batch even when the capture callback returns successfully", async (t) => {
  const paths = await setup(t);
  await assert.rejects(runCapture({
    ...paths,
    capture: async ({ stage }) => writeFile(join(stage, mediaNames[0]), "partial"),
  }), { code: "ENOENT" });
  assert.deepEqual(await readdir(paths.directory), []);
});

test("refuses a concurrent run without removing its app or store", async (t) => {
  const paths = await setup(t);
  const { promise: ready, resolve: setReady } = Promise.withResolvers();
  const { promise: release, resolve: finishFirst } = Promise.withResolvers();
  const first = runCapture({
    ...paths,
    capture: async ({ appRoot, stage }) => {
      await writeFile(join(appRoot, "store"), "first capture");
      setReady(appRoot);
      await release;
      await writeMedia(stage);
    },
  });
  try {
    const appRoot = await ready;
    await assert.rejects(runCapture({
      ...paths,
      outputDirectory: join(paths.directory, "other"),
      capture: () => assert.fail("the second capture started"),
    }), /already reserved/);
    assert.equal(await readFile(join(appRoot, "store"), "utf8"), "first capture");
  } finally {
    finishFirst();
    await first;
  }
  assert.deepEqual(await readdir(paths.directory), ["media"]);
});

test("keeps an output directory created by someone else during capture", async (t) => {
  const paths = await setup(t);
  let foreignDirectory;
  await assert.rejects(runCapture({
    ...paths,
    capture: async ({ stage }) => {
      await writeMedia(stage);
      await mkdir(paths.outputDirectory);
      foreignDirectory = await stat(paths.outputDirectory);
    },
  }), { code: "EEXIST" });
  assert.deepEqual(await readdir(paths.directory), ["media"]);
  assert.deepEqual(await readdir(paths.outputDirectory), []);
  assert.equal((await stat(paths.outputDirectory)).ino, foreignDirectory.ino);
});

async function startFixture(t, name, args) {
  const file = fileURLToPath(new URL(name, import.meta.url));
  const child = fork(file, args, { stdio: ["ignore", "inherit", "inherit", "ipc"], execArgv: [], detached: true });
  const exited = childExit(child);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [message] = await Promise.race([
    once(child, "message"),
    exited.then((status) => { throw new Error(`Fixture exited before ready (${JSON.stringify(status)})`); }),
  ]);
  return { child, exited, message };
}

for (const [signal, status] of Object.entries(signalExitCodes)) {
  test(`removes staged media and the store after ${signal} and server shutdown`, async (t) => {
    const paths = await setup(t);
    const { child, exited, message: { port } } = await startFixture(t, "./runner.fixture.mjs", [paths.directory, paths.outputDirectory]);
    assert.equal(child.kill(signal), true);
    assert.deepEqual(await exited, { code: status, signal: null });
    await assert.rejects(
      fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === "ECONNREFUSED",
    );
    assert.deepEqual(await readdir(paths.directory), []);
  });
}

test("a crash releases the reservation without reusing the old scratch app", async (t) => {
  const paths = await setup(t);
  const { child, exited, message: { appRoot } } = await startFixture(t, "./runner.fixture.mjs", [paths.directory, paths.outputDirectory]);
  assert.equal(child.kill("SIGKILL"), true);
  assert.deepEqual(await exited, { code: null, signal: "SIGKILL" });
  await runCapture({
    ...paths,
    capture: async ({ appRoot: nextRoot, stage }) => {
      assert.notEqual(nextRoot, appRoot);
      await writeMedia(stage);
    },
  });
  assert.equal(await readFile(join(appRoot, "store"), "utf8"), "test store");
});

test("a Vite child ignoring IPC and SIGTERM is reaped before continuing", async (t) => {
  const { child, exited } = await startFixture(t, "./processes.fixture.mjs", ["stall"]);
  assert.deepEqual(await stopVite(child, exited, 50), { code: null, signal: "SIGKILL" });
});

test("aborting the recorder stops and reaps a stuck detached encoder", async (t) => {
  const { exited, message: pid } = await startFixture(t, "./processes.fixture.mjs", ["record"]);
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
