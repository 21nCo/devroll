import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createProbefnError } from '../contracts/errors.js';
import { sameFile } from './file-identity.js';

export function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export function isWithinRoot(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The real path of a repository. A `..` in the given path goes to the parent folder it names, also after a linked folder. */
export function canonicalRepoRoot(repoRoot: string): Promise<string> {
  return realpath(path.resolve(repoRoot));
}

function unsafePath() {
  return createProbefnError({
    code: 'E_STORAGE_WRITE_FAILED',
    message: 'Stored path is linked, changed, or has an unexpected file type.',
  });
}

// The caller supplies a canonical repository root. Probe's owned tree below it
// uses real directories and single-link regular files.
// A file that a save has just replaced can still be seen for a moment, without any link.
async function inspectPath(root: string, filename: string, kind: 'directory' | 'file' | 'replaceable file') {
  if (!isWithinRoot(root, filename)) throw unsafePath();
  const segments = path.relative(root, filename).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    if (!(await lstat(current)).isDirectory()) throw unsafePath();
    current = path.join(current, segment);
  }
  const info = await lstat(current, { bigint: true });
  if (kind === 'directory' ? !info.isDirectory()
    : !info.isFile() || (info.nlink !== 1n && !(kind === 'replaceable file' && info.nlink === 0n))) {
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

const REPLACED_FILE_LOOKS = 20;

/** Another process may save a file by renaming a new one over it. Then the new file is checked from the start. */
export async function openContainedFile(root: string, filename: string): Promise<FileHandle> {
  for (let look = 1; look <= REPLACED_FILE_LOOKS; look += 1) {
    const handle = await openCheckedFile(root, filename);
    if (handle) return handle;
    // Writers that save without a pause need a moment to get out of step with these looks.
    await delay(look);
  }
  throw unsafePath();
}

/** Undefined for a plain file that another plain file replaced during the checks. */
async function openCheckedFile(root: string, filename: string): Promise<FileHandle | undefined> {
  const before = await inspectPath(root, filename, 'replaceable file');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { throw isMissingPath(error) ? unsafePath() : error; });
  let checked = false;
  try {
    const opened = await handle.stat({ bigint: true });
    const after = await inspectPath(root, filename, 'replaceable file');
    if (!opened.isFile() || opened.nlink > 1n) throw unsafePath();
    checked = [before, opened, after].every(info => info.nlink === 1n && sameFile(info, opened));
    return checked ? handle : undefined;
  } catch (error) {
    throw isMissingPath(error) ? unsafePath() : error;
  } finally {
    if (!checked) await handle.close();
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
