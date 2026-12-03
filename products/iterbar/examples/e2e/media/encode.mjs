import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const videoFps = 25;

async function ffmpeg(args, signal, timeout) {
  signal.throwIfAborted();
  const encoding = exec("ffmpeg", ["-nostdin", "-hide_banner", ...args], { signal, timeout, killSignal: "SIGKILL" });
  const child = encoding.child;
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    return await encoding;
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

export async function checkEncoder(signal) {
  const { stdout } = await ffmpeg(["-h", "encoder=libvpx-vp9"], signal, 5_000);
  if (!stdout.startsWith("Encoder libvpx-vp9 [")) throw new Error("FFmpeg must provide libvpx-vp9");
}

export async function encodeVideo(directory, frames, output, signal) {
  const manifest = join(directory, "frames.ffconcat");
  const entries = frames.flatMap(({ name, hold }) => [`file '${name}'`, `duration ${hold}`]);
  const duration = frames.reduce((total, { hold }) => total + hold, 0);
  // FFmpeg needs a following timestamp to keep the last frame for its full hold.
  entries.push(`file '${frames.at(-1).name}'`);
  await writeFile(manifest, ["ffconcat version 1.0", ...entries, ""].join("\n"));
  await ffmpeg([
    "-loglevel", "error",
    "-f", "concat", "-safe", "1", "-i", manifest,
    "-t", duration.toFixed(2), "-vf", `fps=${videoFps},format=yuv420p`,
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "6", "-threads", "2", output,
  ], signal, 20_000);
}
