import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, extname } from "node:path";
import { MAX_ASSET_BYTES, tooLarge } from "../../storage/src/assets/format.js";

/** Whether a regular file is at exactly this path, with no link on the way. */
export function isUnlinkedFile(path: string): boolean {
  try {
    return realpathSync(path) === path && lstatSync(path).isFile();
  } catch {
    return false;
  }
}

// A link put in the file's place is not followed, and a pipe put there does not wait for a writer.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Reads the image at a path that `screenshotPath` found earlier, never past the library's size limit. The path may lead
 * somewhere else by now, and a folder on the way can change at any moment, so no check of the path proves which file was
 * opened. The library names each image by the SHA-256 of its bytes: only bytes with that hash are the library's image,
 * and anything else that was read is refused.
 */
export function readLibraryFile(path: string): Buffer {
  if (!isUnlinkedFile(path)) throw changed(path);
  const descriptor = openSync(path, READ_FLAGS);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile()) throw changed(path);
    if (opened.size > MAX_ASSET_BYTES) throw tooLarge(opened.size);
    const bytes = Buffer.alloc(opened.size);
    let total = 0;
    while (total < bytes.length) {
      const count = readSync(descriptor, bytes, total, bytes.length - total, total);
      if (count === 0) break;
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
