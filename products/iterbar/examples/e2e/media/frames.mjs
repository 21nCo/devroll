import { videoFps } from "./encode.mjs";

// Chromium stamps each screencast frame with the wall-clock time of its swap,
// in milliseconds. The recorder reads the wall clock once, when the first frame
// arrives, and measures later times from there with the monotonic clock. Done
// then shares the frames' origin even when delivery lags capture, and a system
// clock correction during the capture cannot stretch or cut the final hold.
export function frameRecorder({ wallNow = Date.now, monoNow = () => performance.now() } = {}) {
  const frames = [];
  let anchor;
  return {
    frames,
    onFrame({ data, timestamp }) {
      anchor ??= { wall: wallNow(), mono: monoNow() };
      frames.push({ data, timestamp });
    },
    now() {
      if (!anchor) throw new Error("No screencast frame has arrived yet");
      return anchor.wall + monoNow() - anchor.mono;
    },
  };
}

// doneAt is the recorder's now() once the Done state is verified.
export async function finishScreencast(page, frames, donePath, doneAt) {
  await page.screencast.stop();

  // Keep the last frame in each output tick. Timestamp gaps preserve pauses
  // without letting rapid deliveries lengthen the video.
  const sampled = new Map();
  const start = frames[0].timestamp;
  for (const { data, timestamp } of frames) {
    sampled.set(Math.max(0, Math.round((timestamp - start) * videoFps / 1_000)), data);
  }
  const sequence = [...sampled.entries()].sort(([left], [right]) => left - right);
  if (!sequence.some(([, data]) => !data.equals(sequence[0][1]))) {
    throw new Error("Screencast did not capture distinct frames");
  }

  // Chromium can assign a fresh timestamp to a reused compositor frame.
  // End with the screenshot taken after the caller verified the Done state.
  const done = await page.screenshot({ path: donePath, quality: 92, animations: "disabled", caret: "hide" });
  const doneTick = Math.max(sequence.at(-1)[0] + 1, Math.round((doneAt - start) * videoFps / 1_000));
  sequence.push([doneTick, done]);
  return sequence;
}
