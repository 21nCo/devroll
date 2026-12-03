import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

export const mediaNames = ["composer.jpg", "comment-to-done.jpg", "comment-to-done.webm"];

/**
 * Own the app (including its store and cache) for the entire capture. The capture
 * callback must wait for its server and browser to stop before returning.
 */
export async function runCapture({ appRoot, outputDirectory, capture }) {
  const controller = new AbortController();
  const handlers = ["SIGINT", "SIGTERM"].map((signal) => [
    signal, () => controller.abort(Object.assign(new Error(`Capture interrupted by ${signal}`), { signal })),
  ]);
  for (const [signal, handler] of handlers) process.on(signal, handler);

  let stage;
  try {
    const requested = resolve(outputDirectory);
    const parent = await realpath(dirname(requested));
    const output = join(parent, basename(requested));
    if (output === appRoot || output.startsWith(appRoot + sep)) {
      throw new Error("The output directory must be outside the capture app");
    }
    try {
      await lstat(output);
      throw new Error(`Output directory already exists: ${output}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    controller.signal.throwIfAborted();
    try {
      await mkdir(appRoot, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") throw new Error(`Capture app already reserved: ${appRoot}`, { cause: error });
      throw error;
    }

    try {
      controller.signal.throwIfAborted();
      stage = await mkdtemp(join(parent, ".iterbar-media-"));
      await capture({ appRoot, stage, signal: controller.signal });
      controller.signal.throwIfAborted();
      for (const name of mediaNames) {
        const file = await lstat(join(stage, name));
        if (!file.isFile() || file.size === 0) throw new Error(`Incomplete capture: ${name}`);
      }
    } finally {
      await rm(appRoot, { recursive: true });
    }

    controller.signal.throwIfAborted();
    // Claim the destination only after successful capture and server shutdown.
    // On POSIX, rename replaces our empty directory with the complete batch.
    mkdirSync(output);
    try {
      renameSync(stage, output);
      stage = undefined;
    } catch (error) {
      rmdirSync(output);
      throw error;
    }
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true });
    } finally {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  }
}
