import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openContainedFile } from '../../src/storage/contained-read.js';

const hook = vi.hoisted(() => ({ beforeOpen: undefined as (() => Promise<void>) | undefined, afterOpen: undefined as (() => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    // Writes of the test itself use the same function, so only the read is hooked.
    if (typeof args[1] !== 'number') return actual.open(...args);
    await hook.beforeOpen?.();
    const handle = await actual.open(...args);
    await hook.afterOpen?.();
    return handle;
  } };
});

const refused = { code: 'E_STORAGE_WRITE_FAILED' };
let root: string;
let target: string;
let saves: number;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'probe-contained-read-')));
  target = path.join(root, 'folder/entry.txt');
  await mkdir(path.dirname(target));
  await writeFile(target, 'save 0');
  saves = 0;
});
afterEach(async () => {
  hook.beforeOpen = hook.afterOpen = undefined;
  await rm(root, { recursive: true, force: true });
});

async function save() {
  saves += 1;
  await writeFile(`${target}.next`, `save ${saves}`);
  await rename(`${target}.next`, target);
}

async function read() {
  const file = await openContainedFile(root, target);
  try { return await file.readFile('utf8'); }
  finally { await file.close(); }
}

it.each(['beforeOpen', 'afterOpen'] as const)('reads the new file when saves replace it three times (%s)', async moment => {
  hook[moment] = async () => { if (saves < 3) await save(); };
  expect(await read()).toBe('save 3');
});

// Windows needs a right of its own for a link to a file, which not every account has.
const fileLinks = await (async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'probe-file-link-'));
  try { await symlink(path.join(folder, 'other'), path.join(folder, 'link'), 'file'); return true; }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  } finally { await rm(folder, { recursive: true, force: true }); }
})();

it('refuses a file that never stays the same', async () => {
  hook.afterOpen = save;
  await expect(read()).rejects.toMatchObject(refused);
  expect(saves).toBeGreaterThan(1);
});

it.each([
  ['a file with a second link', async () => { await link(target, path.join(root, 'second')); }],
  ...fileLinks ? [['a link to another file', async () => {
    await writeFile(path.join(root, 'other'), 'other');
    await rm(target);
    await symlink(path.join(root, 'other'), target);
  }] as const] : [],
])('refuses %s that takes the place of the file, without another look', async (_name, replace) => {
  let looks = 0;
  hook.afterOpen = async () => { if (looks++ === 0) await replace(); };
  await expect(read()).rejects.toMatchObject(refused);
  expect(looks).toBe(1);
});
