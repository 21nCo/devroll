import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function encodeVideo(directory, frames, output, signal) {
  const manifest = join(directory, "frames.ffconcat");
  const entries = frames.flatMap(({ name, hold }) => [`file '${name}'`, `duration ${hold}`]);
  const duration = frames.reduce((total, { hold }) => total + hold, 0);
  // FFmpeg needs a following timestamp to keep the last frame for its full hold.
  entries.push(`file '${frames.at(-1).name}'`);
  await writeFile(manifest, ["ffconcat version 1.0", ...entries, ""].join("\n"));
  signal.throwIfAborted();

  const encoding = exec("ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-f", "concat", "-safe", "1", "-i", manifest,
    "-t", duration.toFixed(2), "-vf", "fps=25,format=yuv420p",
    "-c:v", "libvpx-vp9", "-threads", "2", output,
  ], { signal, timeout: 20_000, killSignal: "SIGKILL" });
  const child = encoding.child;
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await encoding;
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}
