import { videoFps } from "./encode.mjs";

// Frame timestamps are wall-clock milliseconds from Chromium's compositor.
// doneAt must come from the same clock (Date.now()) so a late first delivery
// cannot shift the Done frame against the live frames.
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
