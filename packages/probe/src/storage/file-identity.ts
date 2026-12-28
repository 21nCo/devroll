import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';

const windows = process.platform === 'win32';

/** A device or inode number. Windows gives files 64-bit numbers; one a JavaScript number cannot hold exactly is kept as hexadecimal text. */
export const fileNumberSchema = z.union([z.number().int().nonnegative().safe(), z.string().regex(/^0x[0-9a-f]{14,32}$/)]);
export type FileNumber = z.infer<typeof fileNumberSchema>;
export interface FileIdentity { dev: FileNumber; ino: FileNumber }
/** What a look at a file tells: `Stats` with an exact identity. */
export interface FileLook extends FileIdentity {
  size: number; mtimeMs: number; nlink: number; mode: number;
  isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean;
}

export function exactFileNumber(value: bigint): FileNumber {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : `0x${value.toString(16)}`;
}
function exactLook(info: BigIntStats): FileLook {
  return { dev: exactFileNumber(info.dev), ino: exactFileNumber(info.ino), size: Number(info.size), mtimeMs: Number(info.mtimeNs) / 1e6,
    nlink: Number(info.nlink), mode: Number(info.mode), isFile: () => info.isFile(), isDirectory: () => info.isDirectory(), isSymbolicLink: () => info.isSymbolicLink() };
}
/** Look at the name itself, never at what a link there leads to. */
export async function lookAt(filename: string): Promise<FileLook> {
  return windows ? exactLook(await lstat(filename, { bigint: true })) : await lstat(filename);
}
export function lookAtSync(filename: string): FileLook {
  return windows ? exactLook(lstatSync(filename, { bigint: true })) : lstatSync(filename);
}
export async function lookAtOpen(file: FileHandle): Promise<FileLook> {
  return windows ? exactLook(await file.stat({ bigint: true })) : await file.stat();
}

type Identity = { dev: FileNumber | bigint | null; ino: FileNumber | bigint | null };
/**
 * Whether two looks name the same file. Some Node versions on Windows report device 0 for a
 * file looked up by its path and the real device for an open file, so there a 0 says nothing.
 */
export function sameFile(left: Identity, right: Identity, platform: NodeJS.Platform = process.platform): boolean {
  if (left.ino === null || left.dev === null || right.dev === null || left.ino !== right.ino) return false;
  return left.dev === right.dev || (platform === 'win32' && (Number(left.dev) === 0 || Number(right.dev) === 0));
}

/** Make a new directory entry durable. Windows cannot flush a directory. */
export async function syncDirectory(directory: string): Promise<void> {
  if (windows) return;
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
