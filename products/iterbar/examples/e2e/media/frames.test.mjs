import assert from "node:assert/strict";
import { test } from "node:test";
import { finishScreencast } from "./frames.mjs";

function mockPage(frames, reused, done) {
  return {
    screencast: {
      async stop() {
        // Chromium delivers the previous image again with a later timestamp.
        frames.push({ data: Buffer.from(reused), timestamp: 1_240 });
      },
    },
    async screenshot({ path }) {
      assert.equal(path, "comment-to-done.jpg");
      return done;
    },
  };
}

test("uses the verified Done screenshot after a reused screencast frame", async () => {
  const composer = Buffer.from("composer image");
  const working = Buffer.from("working image");
  const done = Buffer.from("verified Done screenshot");
  const frames = [{ data: composer, timestamp: 1_000 }, { data: working, timestamp: 1_120 }];
  const page = mockPage(frames, working, done);

  assert.deepEqual(await finishScreencast(page, frames, "comment-to-done.jpg"), [
    [0, composer], [3, working], [6, working], [7, done],
  ]);
});

test("fresh timestamps alone do not make a frozen screencast usable", async () => {
  const composer = Buffer.from("composer image");
  const frames = [{ data: composer, timestamp: 1_000 }];
  const page = mockPage(frames, composer, Buffer.from("verified Done screenshot"));

  await assert.rejects(finishScreencast(page, frames, "comment-to-done.jpg"), /did not capture distinct frames/);
});
