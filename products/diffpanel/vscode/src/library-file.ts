import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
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
 * Reads the image at a path that `screenshotPath` found earlier. The path may lead somewhere else by now, so it is
 * checked again and only the descriptor that passed is read, never past the library's size limit.
 */
export function readLibraryFile(path: string): Buffer {
  if (!isUnlinkedFile(path)) throw changed(path);
  const descriptor = openSync(path, READ_FLAGS);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    // Checked after opening too: a folder on the way could have become a link just before it.
    const current = lstatSync(path, { bigint: true });
    if (!opened.isFile() || !isUnlinkedFile(path) || current.dev !== opened.dev || current.ino !== opened.ino) throw changed(path);
    const size = Number(opened.size);
    if (size > MAX_ASSET_BYTES) throw tooLarge(size);
    // One byte more than expected, to notice a file that grew.
    const bytes = Buffer.alloc(size + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = readSync(descriptor, bytes, total, bytes.length - total, total);
      if (count === 0) break;
      total += count;
    }
    if (total !== size) throw changed(path);
    return bytes.subarray(0, size);
  } finally {
    closeSync(descriptor);
  }
}

function changed(path: string): Error {
  return new Error(`${path} is no longer the image file it was.`);
}
