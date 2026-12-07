// Makes an FFmpeg that can encode VP9 the first one on PATH in CI. When the
// FFmpeg already on PATH provides libvpx-vp9, prints nothing. Otherwise runs
// the install command, checks the binary it installs, links it into
// <link-dir> (a folder that holds only that link) and prints <link-dir>, so
// adding it to PATH changes no other tool.
//
// Usage: node media/select-ffmpeg.mjs <installed-ffmpeg-path> <install-command> <link-dir>
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, rename, rm, stat, symlink } from "node:fs/promises";
import { delimiter, isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { providesVp9 } from "./encode.mjs";

const usage = "Usage: node media/select-ffmpeg.mjs <installed-ffmpeg-path> <install-command> <link-dir>";

// The first regular, executable file of that name on PATH, as a shell finds
// it: relative entries resolve against the working directory, an empty entry
// means the working directory, and ".." is left for the filesystem to follow
// after symlinks, never collapsed first.
async function onPath(name, path = process.env.PATH ?? "") {
  for (const entry of path.split(delimiter)) {
    const candidate = `${entry || "."}${sep}${name}`;
    try {
      if (!(await stat(candidate)).isFile()) continue;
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

// Runs the install command in its own process group, so an abort stops the
// shell and every process it started. Its output goes to stderr.
async function runInstall(install, signal) {
  signal.throwIfAborted();
  const child = spawn("/bin/sh", ["-c", install], { stdio: ["ignore", 2, 2], detached: true });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group has already exited.
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  let status;
  let exitSignal;
  try {
    [status, exitSignal] = await once(child, "close");
  } finally {
    signal.removeEventListener("abort", stop);
  }
  signal.throwIfAborted();
  if (status !== 0) throw new Error(`The FFmpeg install command exited with ${status ?? exitSignal}`);
}

// Returns the directory to put first on PATH, or undefined when the FFmpeg
// already on PATH will do.
export async function selectFfmpeg(installed, install, linkDir, { signal = AbortSignal.timeout(600_000), path } = {}) {
  if (!isAbsolute(installed ?? "") || !install || !isAbsolute(linkDir ?? "")) throw new Error(usage);
  const current = await onPath("ffmpeg", path);
  if (current && await encodesVp9(current, signal)) return undefined;
  console.error(current ? `${current} lacks libvpx-vp9; installing FFmpeg` : "FFmpeg is not on PATH; installing it");
  await runInstall(install, signal);
  if (!await encodesVp9(installed, signal)) throw new Error(`${installed} does not provide libvpx-vp9`);
  await mkdir(linkDir, { recursive: true });
  // Replace the link in one rename, so a concurrent reader never finds it missing.
  const pending = join(linkDir, `.ffmpeg-${randomUUID()}`);
  await symlink(installed, pending);
  try {
    await rename(pending, join(linkDir, "ffmpeg"));
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
  return linkDir;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const [installed, install, linkDir, ...rest] = process.argv.slice(2);
    if (rest.length) throw new Error(usage);
    const directory = await selectFfmpeg(installed, install, linkDir);
    if (directory) console.log(directory);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
