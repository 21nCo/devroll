import { constants, type BigIntStats } from "node:fs";
import { open, readlink, stat, type FileHandle } from "node:fs/promises";

// One descriptor is checked and read, so a link put in the file's place in between is not followed. Non-blocking,
// because opening a pipe would otherwise wait for a writer that never comes.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
// macOS: the open fails when any part of the path is a link. Node passes the flag on but has no name for it.
const MACOS_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000;

// Opens the file at `file`, a real path, or returns null when another file was opened. A folder on the way can become a
// link after the path was checked, so the system has to confirm the open file itself: macOS refuses every link while it
// opens, and Linux names the file a descriptor has open. Node offers neither on Windows, so there only the check of the
// path before the open protects the read, and such a folder is not noticed.
async function openChecked(file: string): Promise<FileHandle | null> {
  if (process.platform === "darwin") return open(file, MACOS_READ_FLAGS);
  const handle = await open(file, READ_FLAGS);
  if (process.platform !== "linux") return handle;
  // Compared as bytes, because decoding could turn another name into this one. Without an answer nothing is confirmed.
  const opened = await readlink(`/proc/self/fd/${handle.fd}`, { encoding: "buffer" }).catch(() => null);
  if (opened?.equals(Buffer.from(file))) return handle;
  await handle.close();
  return null;
}

// Another file can be moved to the same path after the check. On Windows the server keeps to the check of the path.
function isCheckedFile(checked: BigIntStats, opened: BigIntStats): boolean {
  return process.platform === "win32" || (checked.dev === opened.dev && checked.ino === opened.ino);
}

/** Reads a regular file at a previously validated canonical path. Callers handle filesystem errors. */
export async function readCheckedFile(file: string, maxBytes?: number): Promise<Buffer | null> {
  // Only a regular file is opened: a folder or a socket cannot be read, and a pipe would wait.
  const checked = await stat(file, { bigint: true });
  if (!checked.isFile()) return null;
  const handle = await openChecked(file);
  if (!handle) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !isCheckedFile(checked, opened)) return null;
    if (maxBytes === undefined) return await handle.readFile();
    const tooLarge = () => new RangeError(`The file is larger than ${maxBytes / 1024 / 1024} MB.`);
    if (opened.size > BigInt(maxBytes)) throw tooLarge();
    const chunks: Buffer[] = [];
    // The end offset is inclusive, so a file growing past the limit gives one extra byte.
    for await (const chunk of handle.createReadStream({ start: 0, end: maxBytes, autoClose: false })) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    if (data.length > maxBytes) throw tooLarge();
    return data;
  } finally {
    await handle.close();
  }
}
