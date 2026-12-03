import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mediaNames, runCapture } from "./runner.mjs";

async function setup(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "iterbar-media-test-"));
  t.after(() => rm(directory, { recursive: true }));
  return { directory, appRoot: join(directory, "app"), outputDirectory: join(directory, "media") };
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
      setReady();
      await release;
      await writeMedia(stage);
    },
  });
  try {
    await ready;
    await assert.rejects(runCapture({
      ...paths,
      outputDirectory: join(paths.directory, "other"),
      capture: () => assert.fail("the second capture started"),
    }), /already reserved/);
    assert.equal(await readFile(join(paths.appRoot, "store"), "utf8"), "first capture");
  } finally {
    finishFirst();
    await first;
  }
  assert.deepEqual(await readdir(paths.directory), ["media"]);
});

test("keeps an output directory created by someone else during capture", async (t) => {
  const paths = await setup(t);
  await assert.rejects(runCapture({
    ...paths,
    capture: async ({ stage }) => {
      await writeMedia(stage);
      await mkdir(paths.outputDirectory);
    },
  }), { code: "EEXIST" });
  assert.deepEqual(await readdir(paths.directory), ["media"]);
  assert.deepEqual(await readdir(paths.outputDirectory), []);
});

for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`removes staged media and the store after ${signal} and server shutdown`, async (t) => {
    const paths = await setup(t);
    const file = fileURLToPath(new URL("./runner.fixture.mjs", import.meta.url));
    const child = fork(file, [paths.appRoot, paths.outputDirectory], { stdio: ["ignore", "inherit", "inherit", "ipc"], execArgv: [] });
    const exited = once(child, "exit");
    const ready = once(child, "message");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    const [port] = await Promise.race([
      ready,
      exited.then(([code]) => { throw new Error(`Fixture exited before listening (${code})`); }),
    ]);
    assert.equal(child.kill(signal), true);
    assert.deepEqual(await exited, [status, null]);
    await assert.rejects(
      fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === "ECONNREFUSED",
    );
    assert.deepEqual(await readdir(paths.directory), []);
  });
}
