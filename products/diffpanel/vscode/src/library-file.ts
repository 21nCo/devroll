import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, extname } from "node:path";
import { MAX_ASSET_BYTES, tooLarge } from "../../storage/src/assets/format.js";

/** Whether a regular file is at exactly this path, with no link on the way. */
export function isUnlinkedFile(path: string): boolean {
  try {
    const samePath = process.platform === "linux"
      ? realpathSync.native(path, { encoding: "buffer" }).equals(Buffer.from(path))
      : realpathSync(path) === path;
    return samePath && lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Whether this system can say which file is open. Where it can, a library file is read here and its path goes nowhere else. */
export const provesOpenFile = (): boolean => process.platform === "darwin" || process.platform === "linux";

// A pipe put in the file's place does not wait for a writer.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
/** macOS: the open fails when any part of the path is a link. Node passes the flag on but has no name for it. */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * Opens the file at exactly this path, or throws. A folder on the way can become a link at any moment, so a look at the
 * path proves nothing about the file that was opened. The system has to say it about the open file itself: macOS refuses
 * every link while it opens, and Linux names the file a descriptor has open. Node offers neither on Windows, so nothing
 * is opened there.
 */
export function openUnlinked(path: string): number {
  if (!provesOpenFile()) throw new Error(`This system cannot tell whether ${path} is opened inside the image library.`);
  if (process.platform === "darwin") return openSync(path, READ_FLAGS | O_NOFOLLOW_ANY);
  const descriptor = openSync(path, READ_FLAGS | constants.O_NOFOLLOW);
  try {
    // Preserve pathname bytes that would otherwise decode to the replacement character.
    const openedPath = readlinkSync(`/proc/self/fd/${descriptor}`, { encoding: "buffer" });
    if (!openedPath.equals(Buffer.from(path))) throw changed(path);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

/**
 * Reads the image at a path that `screenshotPath` found earlier, never past the library's size limit. The path may lead
 * somewhere else by now, so nothing is read before the open file is known to be the one at this path. The library names
 * each image by the SHA-256 of its bytes, and other bytes are refused.
 */
export function readLibraryFile(path: string): Buffer {
  if (!isUnlinkedFile(path)) throw changed(path);
  const descriptor = openUnlinked(path);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile()) throw changed(path);
    if (opened.size > MAX_ASSET_BYTES) throw tooLarge(opened.size);
    const bytes = Buffer.alloc(opened.size);
    let total = 0;
    while (total < bytes.length) {
      const count = readSync(descriptor, bytes, total, bytes.length - total, total);
      // Cut short since its size was taken. The rest of the buffer is zeros that no read delivered.
      if (count === 0) throw changed(path);
      total += count;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== basename(path, extname(path))) throw changed(path);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function changed(path: string): Error {
  return new Error(`${path} is no longer the image file it was.`);
}
