import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const mediaNames = ["composer.jpg", "comment-to-done.jpg", "comment-to-done.webm"];
export const signalExitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const filesystem = fileURLToPath(new URL("./filesystem.py", import.meta.url));

function filesystemOperation(args, busy, fd) {
  const stdio = ["ignore", "ignore", "pipe"];
  if (fd !== undefined) stdio.push(fd);
  const result = spawnSync("python3", [filesystem, ...args], { detached: true, encoding: "utf8", stdio });
  if (result.error) throw result.error;
  if (result.status === 2) throw Object.assign(new Error(busy), { code: "EEXIST" });
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Filesystem helper exited with ${result.signal}`);
}

async function requireNewOutput(output) {
  try {
    await lstat(output);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw Object.assign(new Error(`Output directory already exists: ${output}`), { code: "EEXIST" });
}

/**
 * Own the app (including its store and cache) for the entire capture. The capture
 * callback must wait for its server and browser to stop before returning.
 */
export async function runCapture({ example, scratchParent = tmpdir(), outputDirectory, capture }) {
  const controller = new AbortController();
  const handlers = Object.keys(signalExitCodes).map((signal) => [
    signal, () => controller.abort(Object.assign(new Error(`Capture interrupted by ${signal}`), { signal })),
  ]);
  for (const [signal, handler] of handlers) process.on(signal, handler);

  let reservation;
  let stage;
  try {
    const requested = resolve(outputDirectory);
    const parent = await realpath(dirname(requested));
    const output = join(parent, basename(requested));
    await requireNewOutput(output);

    controller.signal.throwIfAborted();
    reservation = await open(example, "r");
    filesystemOperation(["reserve"], `Capture app already reserved: ${example}`, reservation.fd);
    const appRoot = await mkdtemp(join(await realpath(scratchParent), "iterbar-media-app-"));

    try {
      controller.signal.throwIfAborted();
      // Let the filesystem resolve aliases while the scratch directory exists.
      await requireNewOutput(output);
      stage = await mkdtemp(join(parent, ".iterbar-media-"));
      await capture({ appRoot, stage, signal: controller.signal });
      controller.signal.throwIfAborted();
      for (const name of mediaNames) {
        const file = await lstat(join(stage, name));
        if (!file.isFile() || file.size === 0) throw new Error(`Incomplete capture: ${name}`);
      }
      await chmod(stage, 0o777 & ~process.umask());
    } finally {
      await rm(appRoot, { recursive: true });
    }

    controller.signal.throwIfAborted();
    filesystemOperation(["publish", stage, output], `Output directory already exists: ${output}`);
    stage = undefined;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true });
    } finally {
      try {
        await reservation?.close();
      } finally {
        for (const [signal, handler] of handlers) process.off(signal, handler);
      }
    }
  }
}
