// Prints the directory of an FFmpeg that can encode VP9, for CI to put first
// on PATH. Keeps the FFmpeg already on PATH when it provides libvpx-vp9.
// Otherwise runs the install command and checks the binary it installs.
//
// Usage: node media/select-ffmpeg.mjs <installed-ffmpeg-path> <install-command>
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { providesVp9 } from "./encode.mjs";

async function onPath(name, path = process.env.PATH ?? "") {
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

async function encodesVp9(binary, signal) {
  try {
    return await providesVp9(signal, binary);
  } catch (error) {
    signal.throwIfAborted();
    console.error(`${binary} could not describe libvpx-vp9: ${error.message}`);
    return false;
  }
}

export async function selectFfmpeg(installed, install, { signal = AbortSignal.timeout(600_000), path } = {}) {
  if (!isAbsolute(installed ?? "") || !install) {
    throw new Error("Usage: node media/select-ffmpeg.mjs <installed-ffmpeg-path> <install-command>");
  }
  const current = await onPath("ffmpeg", path);
  if (current && await encodesVp9(current, signal)) return dirname(current);
  console.error(current ? `${current} lacks libvpx-vp9; installing FFmpeg` : "FFmpeg is not on PATH; installing it");
  signal.throwIfAborted();
  const result = spawnSync("/bin/sh", ["-c", install], { stdio: ["ignore", 2, 2], timeout: 600_000, killSignal: "SIGKILL" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`The FFmpeg install command exited with ${result.status ?? result.signal}`);
  if (!await encodesVp9(installed, signal)) throw new Error(`${installed} does not provide libvpx-vp9`);
  return dirname(installed);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const [installed, install, ...rest] = process.argv.slice(2);
    if (rest.length) throw new Error("Usage: node media/select-ffmpeg.mjs <installed-ffmpeg-path> <install-command>");
    console.log(await selectFfmpeg(installed, install));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
