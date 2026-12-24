import { lstat, realpath } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { AssetError } from "./errors.js";

/**
 * Refuses a path of the library that a link leads out of `home`, so the store creates, writes and deletes nothing
 * elsewhere. `home` is a real path and `path` is below it. The nearest part of `path` that exists has to resolve inside
 * `home`, because what is missing below it is created there. A link with no target, or one that loops, is refused too.
 */
export async function requireInLibrary(home: string, path: string): Promise<void> {
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  for (let part = path; part !== home; part = dirname(part)) {
    let linked = false;
    try {
      linked = (await lstat(part)).isSymbolicLink();
      const real = await realpath(part);
      if (real === home || real.startsWith(prefix)) return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Not there yet: its folder decides.
      if (code === "ENOENT" && !linked) continue;
      if (code !== "ENOENT" && code !== "ELOOP") throw error;
    }
    throw new AssetError("outside-library", `${part} links out of the library folder ${home}, or to nothing.`);
  }
}
