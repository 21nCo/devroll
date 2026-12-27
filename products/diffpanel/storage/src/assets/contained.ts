import { lstat, realpath } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { AssetError } from "./errors.js";

/**
 * The text of a path's bytes, or null when they are not valid UTF-8: decoding such a name could turn it into the name of
 * another folder, so it is never compared or used as text.
 */
export function pathText(bytes: Buffer): string | null {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

/** A real path, or null when `pathText` refuses its name. */
export async function canonicalPath(path: string): Promise<string | null> {
  return pathText(await realpath(path, { encoding: "buffer" }));
}

/**
 * Whether `path` stays inside `root`, a real path, for something about to be read, created, written or deleted there.
 * The nearest part of `path` that exists has to resolve to `root` or below it, because what is missing under that part
 * is created there. A link with no target, or one that loops or runs through a file, does not stay inside.
 */
export async function resolvesInside(root: string, path: string): Promise<boolean> {
  // Real paths are compared exactly: path.relative() ignores case on Windows.
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  for (let part = path; ; part = dirname(part)) {
    let linked = false;
    try {
      linked = (await lstat(part)).isSymbolicLink();
      const real = await canonicalPath(part);
      return real !== null && (real === root || real.startsWith(prefix));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR" || code === "ELOOP") return false;
      if (code !== "ENOENT") throw error;
      if (linked) return false;
      // Not there yet: its folder decides.
    }
  }
}

/** Refuses a path of the library that a link leads out of `home`, a real path. */
export async function requireInLibrary(home: string, path: string): Promise<void> {
  if (await resolvesInside(home, path)) return;
  throw new AssetError("outside-library", `${path} is linked out of the library folder ${home}, or to nothing.`);
}
