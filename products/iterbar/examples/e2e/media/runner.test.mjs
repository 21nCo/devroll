import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPublisher, mediaNames, stageMedia } from "./runner.mjs";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "iterbar-media-test-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return { parent, output: join(parent, "media") };
}

const writeMedia = (stage) => Promise.all(mediaNames.map((name) => writeFile(join(stage, name), "test fixture")));
const nativePublisher = { skip: !["darwin", "linux"].includes(process.platform) };

test("publishes every file after capture completes", nativePublisher, async (t) => {
  const { output, parent } = await fixture(t);
  await stageMedia(output, new AbortController().signal, async (stage) => {
    await checkPublisher(stage);
    await writeMedia(stage);
    assert.ok(!(await readdir(parent)).includes("media"));
  });
  assert.deepEqual((await readdir(output)).sort(), [...mediaNames].sort());
  assert.deepEqual(await readdir(parent), ["media"]);
});

test("discards staged media when capture fails or is interrupted", async (t) => {
  const { output, parent } = await fixture(t);
  for (const interrupted of [false, true]) {
    const controller = new AbortController();
    const failure = new Error("capture stopped");
    await assert.rejects(stageMedia(output, controller.signal, async (stage) => {
      await writeMedia(stage);
      if (interrupted) controller.abort(failure);
      else throw failure;
    }), failure);
    assert.deepEqual(await readdir(parent), []);
  }
});

test("preserves an output directory claimed during capture", nativePublisher, async (t) => {
  const { output, parent } = await fixture(t);
  await assert.rejects(stageMedia(output, new AbortController().signal, async (stage) => {
    await writeMedia(stage);
    await mkdir(output);
  }), { code: "EEXIST" });
  assert.deepEqual(await readdir(output), []);
  assert.deepEqual(await readdir(parent), ["media"]);
});

test("names python3 when it is not on PATH", nativePublisher, async (t) => {
  const { output, parent } = await fixture(t);
  const emptyPath = join(parent, "empty-path");
  await mkdir(emptyPath);
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  process.env.PATH = emptyPath;
  await assert.rejects(stageMedia(output, new AbortController().signal, checkPublisher), /requires python3 on PATH/);
});
