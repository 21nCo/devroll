import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const mediaNames = ["composer.jpg", "comment-to-done.jpg", "comment-to-done.webm"];
const publish = fileURLToPath(new URL("./publish.py", import.meta.url));

function inspect(path) {
  return lstat(path, { bigint: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

function publisher(args) {
  return spawnSync("python3", [publish, ...args], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
}

function requirePublished(result) {
  if (result.error?.code === "ENOENT") throw new Error("Media capture requires python3 on PATH");
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Media publisher failed (${result.status ?? result.signal})`);
}

export async function checkPublisher(stage) {
  if (!["darwin", "linux"].includes(process.platform)) throw new Error("Media capture requires macOS or Linux");
  const probe = await mkdtemp(join(stage, ".rename-"));
  try {
    const source = join(probe, "source");
    await mkdir(source);
    requirePublished(publisher([source, join(probe, "destination")]));
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

export async function stageMedia(outputDirectory, signal, capture) {
  const output = resolve(outputDirectory);
  if (await inspect(output)) throw new Error(`Output directory already exists: ${output}`);

  const stage = await mkdtemp(join(dirname(output), ".iterbar-media-"));
  try {
    await capture(stage);
    signal.throwIfAborted();
    for (const name of mediaNames) {
      const file = await lstat(join(stage, name));
      if (!file.isFile() || file.size === 0) throw new Error(`Incomplete capture: ${name}`);
    }

    await chmod(stage, 0o777 & ~process.umask());
    const original = await lstat(stage, { bigint: true });
    signal.throwIfAborted();
    const result = publisher([stage, output]);
    if (result.status === 0) return;
    if (result.status === 2) {
      throw Object.assign(new Error(`Output directory already exists: ${output}`), { code: "EEXIST" });
    }
    // The helper can be interrupted after the rename. The staged directory's
    // identity is preserved by the rename, even if the helper exits abnormally.
    const destination = await inspect(output);
    if (destination?.dev === original.dev && destination.ino === original.ino) return;
    requirePublished(result);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
