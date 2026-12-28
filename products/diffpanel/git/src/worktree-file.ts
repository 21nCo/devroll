import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

// Non-blocking, because opening a pipe put in the file's place would otherwise wait for a writer that never comes.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

export class WorktreeFileTooLargeError extends Error {}

export interface WorktreeReadHooks {
  beforeOpen?: () => void | Promise<void>;
  afterOpen?: () => void | Promise<void>;
}

export async function readWorktreeFile(
  repositoryRoot: string,
  filePath: string,
  maxBytes: number,
  hooks: WorktreeReadHooks = {},
): Promise<Buffer> {
  const absolute = containedPath(repositoryRoot, filePath);
  const initial = await lstat(absolute, { bigint: true });
  if (initial.isSymbolicLink()) return await readStableSymlink(repositoryRoot, filePath, absolute, initial, maxBytes);
  if (!initial.isFile()) throw new Error(`Review path is not a regular file: ${filePath}`);
  if (initial.size > maxBytes) throw new WorktreeFileTooLargeError();

  await hooks.beforeOpen?.();
  const handle = await open(absolute, READ_FLAGS);
  try {
    await hooks.afterOpen?.();
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) {
      // The inspected file is gone, so a capture tries again as it does for a missing file.
      throw Object.assign(new Error(`Review path is not a regular file: ${filePath}`), { code: "ENOENT" });
    }
    // Before the size, so that a larger file put in its place counts as changed and not as too large.
    if (!sameFile(initial, opened)) throw new Error(`Review path changed during capture: ${filePath}`);
    if (opened.size > maxBytes) throw new WorktreeFileTooLargeError();
    await assertDescriptorStillContained(repositoryRoot, filePath, absolute, opened);
    return await readBounded(handle, maxBytes);
  } finally {
    await handle.close();
  }
}

async function readStableSymlink(
  repositoryRoot: string,
  filePath: string,
  absolute: string,
  initial: BigIntStats,
  maxBytes: number,
): Promise<Buffer> {
  const target = await readlink(absolute);
  if (Buffer.byteLength(target, "utf8") > maxBytes) throw new WorktreeFileTooLargeError();
  await assertNoIntermediateSymlinks(repositoryRoot, filePath);
  const current = await lstat(absolute, { bigint: true });
  if (!current.isSymbolicLink() || !sameFile(initial, current) || await readlink(absolute) !== target) {
    throw new Error(`Review path changed during capture: ${filePath}`);
  }
  return Buffer.from(target, "utf8");
}

async function assertDescriptorStillContained(
  repositoryRoot: string,
  filePath: string,
  absolute: string,
  opened: BigIntStats,
): Promise<void> {
  await assertNoIntermediateSymlinks(repositoryRoot, filePath);
  const current = await lstat(absolute, { bigint: true });
  if (!current.isFile() || !sameFile(opened, current)) {
    throw new Error(`Review path changed during capture: ${filePath}`);
  }
}

async function assertNoIntermediateSymlinks(repositoryRoot: string, filePath: string): Promise<void> {
  const segments = filePath.split("/");
  let current = repositoryRoot;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) throw new Error(`Review path has a symbolic-link parent: ${filePath}`);
    if (!metadata.isDirectory()) throw new Error(`Review path parent is not a directory: ${filePath}`);
  }
}

async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw new WorktreeFileTooLargeError();
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

function containedPath(repositoryRoot: string, filePath: string): string {
  const absolute = resolve(repositoryRoot, filePath);
  const relation = relative(repositoryRoot, absolute);
  if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error(`Unsafe repository path: ${filePath}`);
  }
  return absolute;
}

// Compared as bigints, because large inode numbers that differ can become the same JavaScript number.
function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
