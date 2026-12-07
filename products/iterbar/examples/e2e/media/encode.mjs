import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const videoFps = 50;

async function ffmpeg(args, signal, timeout, binary = "ffmpeg") {
  signal.throwIfAborted();
  const encoding = exec(binary, ["-nostdin", "-hide_banner", ...args], { signal, timeout, killSignal: "SIGKILL" });
  const child = encoding.child;
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    return await encoding;
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

// True when the FFmpeg binary describes the libvpx-vp9 encoder. A binary
// without it prints "Codec 'libvpx-vp9' is not recognized" and exits 0.
export async function providesVp9(signal, binary = "ffmpeg") {
  const { stdout } = await ffmpeg(["-h", "encoder=libvpx-vp9"], signal, 5_000, binary);
  return stdout.startsWith("Encoder libvpx-vp9 [");
}

export async function checkEncoder(signal) {
  if (!await providesVp9(signal)) throw new Error("FFmpeg must provide libvpx-vp9");
}

export async function encodeVideo(directory, frames, output, signal) {
  const manifest = join(directory, "frames.ffconcat");
  // The concat demuxer requires safe mode off for per-file options. Accept
  // only the numbered JPEG names this recorder writes into its private stage.
  const frameEntry = (name) => {
    if (!/^frame-\d+\.jpg$/.test(name)) throw new Error("Unexpected capture frame filename");
    return [`file '${name}'`, `option framerate ${videoFps}`];
  };
  const entries = frames.flatMap(({ name, hold }) => [...frameEntry(name), `duration ${hold}`]);
  const duration = frames.reduce((total, { hold }) => total + hold, 0);
  // FFmpeg needs a following timestamp to keep the last frame for its full hold.
  entries.push(...frameEntry(frames.at(-1).name));
  await writeFile(manifest, ["ffconcat version 1.0", ...entries, ""].join("\n"));
  await ffmpeg([
    "-loglevel", "error",
    "-f", "concat", "-safe", "0", "-i", manifest,
    "-t", duration.toFixed(2), "-vf", `fps=${videoFps},format=yuv420p`,
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "6", "-threads", "2", output,
  ], signal, 20_000);
}
