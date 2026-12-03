import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const mediaNames = ["composer.jpg", "comment-to-done.jpg", "comment-to-done.webm"];
const publish = fileURLToPath(new URL("./publish.py", import.meta.url));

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

    await chmod(stage, 0o777 & ~process.umask());
    signal.throwIfAborted();
    const result = spawnSync("python3", [publish, stage, output], {
      encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    if (result.status === 2) {
      throw Object.assign(new Error(`Output directory already exists: ${output}`), { code: "EEXIST" });
    }
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `Publishing media failed (${result.status ?? result.signal})`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
