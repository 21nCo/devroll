import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DATA_DIRECTORY, DEFAULT_FRAMES_DIRECTORY } from "../contract.js";
import { DesignplaneFileError, errnoCode } from "./errors.js";

/** Forward slashes, as paths appear in the contract. */
export function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/** True when `child` is `parent` or lies below it. Both must be absolute and normalised. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** The real path of the deepest existing ancestor of `path`, joined with the part that does not exist yet. */
export async function realPathOfNearest(path: string): Promise<string> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (errnoCode(error) !== "ENOENT" && errnoCode(error) !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(current.slice(parent.length).replace(/^[\\/]/, ""));
      current = parent;
    }
  }
}

/**
 * Resolves an untrusted project-relative path and confirms that it stays inside `root` after symbolic links are
 * followed. `root` must be an existing directory. Returns the absolute path (not the real path) of the target.
 */
export async function resolveInside(root: string, untrusted: string, label = "path"): Promise<string> {
  if (untrusted.includes("\0")) throw new DesignplaneFileError("invalid_path", `The ${label} contains a null byte.`);
  if (isAbsolute(untrusted)) throw new DesignplaneFileError("invalid_path", `The ${label} must be relative to the project root.`);
  const absolute = resolve(root, untrusted);
  if (!isInside(resolve(root), absolute)) throw new DesignplaneFileError("invalid_path", `The ${label} leaves the project.`);
  const realRoot = await realpath(root);
  if (!isInside(realRoot, await realPathOfNearest(absolute))) {
    throw new DesignplaneFileError("invalid_path", `The ${label} leaves the project through a symbolic link.`);
  }
  return absolute;
}

/** Refuses a path whose final entry is a symbolic link; a missing entry is fine. */
export async function refuseSymlink(path: string, label = "path"): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new DesignplaneFileError("invalid_path", `The ${label} is a symbolic link.`);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
}

/** Project-relative frames directory, validated: relative, inside the project, and not the data directory. */
export function normaliseFramesDirectory(framesDirectory: string | undefined): string {
  const value = toPosix(framesDirectory ?? DEFAULT_FRAMES_DIRECTORY).replace(/^\.\//, "").replace(/\/+$/, "");
  const parts = value.split("/");
  if (value === "" || isAbsolute(value) || parts.some((part) => part === ".." || part === "." || part === "")) {
    throw new DesignplaneFileError("invalid_path", `framesDirectory ${JSON.stringify(framesDirectory)} must be a relative path inside the project.`);
  }
  if (parts[0] === DATA_DIRECTORY || parts[0] === "node_modules" || parts[0] === ".git") {
    throw new DesignplaneFileError("invalid_path", `framesDirectory cannot be inside ${parts[0]}.`);
  }
  return value;
}

/** Writes a file through a temporary sibling and a rename, so readers never see half of it. */
export async function writeFileAtomic(path: string, data: string | Uint8Array, options: { exclusive?: boolean; mode?: number } = {}): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", options.mode ?? 0o644);
  try {
    // Opening applies the user's mask to the mode.
    if (options.mode !== undefined) await handle.chmod(options.mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    if (options.exclusive) {
      // link() fails when the target exists, which rename() would silently replace.
      await link(temporary, path);
      await rm(temporary, { force: true });
    } else {
      await rename(temporary, path);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
