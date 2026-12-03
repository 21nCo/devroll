import { lstat, mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const mediaNames = ["composer.jpg", "comment-to-done.jpg", "comment-to-done.webm"];

export async function stageMedia(outputDirectory, signal, capture) {
  const output = resolve(outputDirectory);
  const exists = await lstat(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (exists) throw new Error(`Output directory already exists: ${output}`);

  const stage = await mkdtemp(join(dirname(output), ".iterbar-media-"));
  try {
    await capture(stage);
    signal.throwIfAborted();
    for (const name of mediaNames) {
      const file = await lstat(join(stage, name));
      if (!file.isFile() || file.size === 0) throw new Error(`Incomplete capture: ${name}`);
    }

    // Claim the name exclusively, then replace our empty directory with the complete set.
    signal.throwIfAborted();
    await mkdir(output);
    try {
      signal.throwIfAborted();
      await rename(stage, output);
    } catch (error) {
      await rmdir(output);
      throw error;
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
