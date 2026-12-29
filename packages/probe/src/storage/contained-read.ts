import { constants } from 'node:fs';
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { createProbefnError } from '../contracts/errors.js';
import { sameFile } from './file-identity.js';

export function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export function isWithinRoot(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function unsafePath() {
  return createProbefnError({
    code: 'E_STORAGE_WRITE_FAILED',
    message: 'Stored path is linked, changed, or has an unexpected file type.',
  });
}

// The caller supplies a canonical repository root. Probe's owned tree below it
// uses real directories and single-link regular files.
async function inspectPath(root: string, filename: string, kind: 'directory' | 'file') {
  if (!isWithinRoot(root, filename)) throw unsafePath();
  const segments = path.relative(root, filename).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    if (!(await lstat(current)).isDirectory()) throw unsafePath();
    current = path.join(current, segment);
  }
  const info = await lstat(current, { bigint: true });
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) {
    throw unsafePath();
  }
  return info;
}

export async function assertContainedDirectory(root: string, filename: string): Promise<void> {
  await inspectPath(root, filename, 'directory');
}

export async function assertContainedRegularFile(root: string, filename: string): Promise<void> {
  await inspectPath(root, filename, 'file');
}

export async function openContainedFile(root: string, filename: string): Promise<FileHandle> {
  const before = await inspectPath(root, filename, 'file');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { throw isMissingPath(error) ? unsafePath() : error; });
  try {
    const opened = await handle.stat({ bigint: true });
    const after = await inspectPath(root, filename, 'file');
    if (!opened.isFile() || opened.nlink !== 1n || !sameFile(before, opened)
      || !sameFile(after, opened)) throw unsafePath();
    return handle;
  } catch (error) {
    await handle.close();
    throw isMissingPath(error) ? unsafePath() : error;
  }
}

export async function readContainedDirectory(root: string, filename: string): Promise<string[]> {
  const before = await inspectPath(root, filename, 'directory');
  try {
    const entries = await readdir(filename);
    const after = await inspectPath(root, filename, 'directory');
    if (before.dev !== after.dev || before.ino !== after.ino) throw unsafePath();
    return entries;
  } catch (error) {
    throw isMissingPath(error) ? unsafePath() : error;
  }
}
