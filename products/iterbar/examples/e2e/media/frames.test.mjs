import assert from "node:assert/strict";
import { test } from "node:test";
import { videoFps } from "./encode.mjs";
import { finishScreencast } from "./frames.mjs";

function mockPage(frames, reused, done, lateTimestamp) {
  return {
    screencast: {
      async stop() {
        // Chromium delivers the previous image again with a later timestamp.
        if (lateTimestamp !== undefined) frames.push({ data: Buffer.from(reused), timestamp: lateTimestamp });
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
  const page = mockPage(frames, working, done, 1_240);

  assert.deepEqual(await finishScreencast(page, frames, "comment-to-done.jpg", 1_240), [
    [0, composer], [6, working], [12, working], [13, done],
  ]);
});

test("holds a sparse live frame for the full half-second pause before Done", async () => {
  const composer = Buffer.from("composer image");
  const working = Buffer.from("working image");
  const done = Buffer.from("verified Done screenshot");
  const frames = [{ data: composer, timestamp: 1_000 }, { data: working, timestamp: 1_120 }];
  const page = mockPage(frames, working, done);

  const sequence = await finishScreencast(page, frames, "comment-to-done.jpg", 1_620);
  assert.deepEqual(sequence, [[0, composer], [6, working], [31, done]]);
  assert.equal((sequence[2][0] - sequence[1][0]) * 1_000 / videoFps, 500);
});

test("a delayed first delivery does not shorten the pause before Done", async () => {
  // Chromium captures the first frame at 1,000 ms but delivers it to Node at
  // 1,100 ms. The last live frame is captured at 1,120 ms and Done is
  // confirmed at 1,620 ms on the same wall clock. Timing Done from the first
  // delivery would place it at tick 26 (a 400 ms hold); the capture clock
  // keeps the full 500 ms.
  const composer = Buffer.from("composer image");
  const working = Buffer.from("working image");
  const done = Buffer.from("verified Done screenshot");
  const frames = [{ data: composer, timestamp: 1_000 }, { data: working, timestamp: 1_120 }];
  const page = mockPage(frames, working, done);

  const sequence = await finishScreencast(page, frames, "comment-to-done.jpg", 1_620);
  assert.deepEqual(sequence.at(-1), [31, done]);
  assert.equal((sequence.at(-1)[0] - sequence.at(-2)[0]) * 1_000 / videoFps, 500);
});

test("fresh timestamps alone do not make a frozen screencast usable", async () => {
  const composer = Buffer.from("composer image");
  const frames = [{ data: composer, timestamp: 1_000 }];
  const page = mockPage(frames, composer, Buffer.from("verified Done screenshot"), 1_240);

  await assert.rejects(finishScreencast(page, frames, "comment-to-done.jpg", 1_740), /did not capture distinct frames/);
});
