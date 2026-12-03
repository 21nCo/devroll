import { videoFps } from "./encode.mjs";

export async function finishScreencast(page, frames, donePath) {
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
  sequence.push([sequence.at(-1)[0] + 1, done]);
  return sequence;
}
