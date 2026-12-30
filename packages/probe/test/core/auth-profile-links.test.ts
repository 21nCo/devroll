import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { AuthProfileStore } from '../../src/core/index.js';
import { ArtifactStore } from '../../src/storage/index.js';
import { safeDirectory } from '../../src/storage/run-quota.js';

const state = { cookies: [], origins: [{ origin: 'http://127.0.0.1:1', localStorage: [{ name: 'plan', value: 'test-plan' }] }] };
let parent: string, repoRoot: string, outside: string;

const storeAt = (root: string) => new AuthProfileStore({ repoRoot: root, artifactStore: new ArtifactStore({ repoRoot: root }) });
const linked = { code: 'E_STORAGE_WRITE_FAILED' };

beforeEach(async () => {
  parent = await realpath(await mkdtemp(path.join(tmpdir(), 'probe-profile-links-')));
  repoRoot = path.join(parent, 'repo');
  outside = path.join(parent, 'outside');
  await mkdir(repoRoot);
  await mkdir(path.join(outside, 'member'), { recursive: true });
});
afterEach(() => rm(parent, { recursive: true, force: true }));

it.each(['.artifacts', '.artifacts/auth-profiles', '.artifacts/auth-profiles/member'])('neither saves nor loads a profile through a linked %s', async folder => {
  const target = folder.endsWith('member') ? path.join(outside, 'member') : outside;
  const profile = path.join(outside, folder === '.artifacts' ? 'auth-profiles/member' : 'member');
  await mkdir(profile, { recursive: true });
  await mkdir(path.dirname(path.join(repoRoot, folder)), { recursive: true });
  await symlink(target, path.join(repoRoot, folder), 'junction');
  const mode = (await stat(target)).mode;

  await expect(storeAt(repoRoot).saveProfile({ profileId: 'member', storageState: state })).rejects.toMatchObject(linked);
  expect(await readdir(profile)).toEqual([]);
  expect((await stat(target)).mode).toBe(mode);

  await writeFile(path.join(profile, 'storage-state.json'), JSON.stringify(state));
  await expect(storeAt(repoRoot).loadProfile('member')).rejects.toMatchObject(linked);
  await expect(storeAt(repoRoot).initializeSessionStorageFromProfile({ profileId: 'member', runId: 'run' })).rejects.toMatchObject(linked);
});

it('does not load a linked profile file and replaces it on a save', async ({ skip }) => {
  const other = path.join(outside, 'other.json');
  await writeFile(other, '{"cookies":[],"origins":[]}');
  await mkdir(path.join(repoRoot, '.artifacts/auth-profiles/member'), { recursive: true });
  // Windows needs a right of its own for a link to a file, which not every account has.
  const link = await symlink(other, path.join(repoRoot, '.artifacts/auth-profiles/member/storage-state.json')).catch(error => error as NodeJS.ErrnoException);
  if (process.platform === 'win32' && link?.code === 'EPERM') skip();
  expect(link).toBeUndefined();

  await expect(storeAt(repoRoot).loadProfile('member')).rejects.toMatchObject(linked);
  await storeAt(repoRoot).saveProfile({ profileId: 'member', storageState: state });
  expect(await readFile(other, 'utf8')).toBe('{"cookies":[],"origins":[]}');
  expect((await storeAt(repoRoot).loadProfile('member')).storageState).toEqual(state);
});

it('saves and loads when the repository itself is reached through a link', async () => {
  const alias = path.join(parent, 'alias');
  await symlink(repoRoot, alias, 'junction');
  await storeAt(alias).saveProfile({ profileId: 'member', storageState: state });
  expect((await storeAt(alias).loadProfile('member')).storageState).toEqual(state);
  expect((await storeAt(repoRoot).loadProfile('member')).storageState).toEqual(state);
});

it('finishes a save in the folder it checked when the link to the repository changes', async () => {
  const alias = path.join(parent, 'alias');
  const other = path.join(parent, 'other');
  await mkdir(path.join(other, '.artifacts/auth-profiles/member'), { recursive: true });
  await symlink(repoRoot, alias, 'junction');
  const store = storeAt(alias);
  const relative = store.getProfileStorageStatePath('member');
  type Writer = { writeProfile(relativePath: string, write: (file: { writeFile(text: string): Promise<void> }) => Promise<void>): Promise<void> };
  await (store as unknown as Writer).writeProfile(relative, async file => {
    await rm(alias);
    await symlink(other, alias, 'junction');
    await file.writeFile(JSON.stringify(state));
  });
  expect(JSON.parse(await readFile(path.join(repoRoot, relative), 'utf8'))).toEqual(state);
  expect(await readdir(path.join(other, '.artifacts/auth-profiles/member'))).toEqual([]);
});

it.each([['qa admin', 'qa-admin'], ['qa/admin', 'qa-admin'], [' member', 'member'], ['qa--admin', 'qa-admin'], ['member-', 'member']])('refuses the profile name %j and names %s', async (profileId, usable) => {
  const store = storeAt(repoRoot);
  await store.saveProfile({ profileId: usable, storageState: state });
  const refused = { code: 'E_CONFIG_INVALID', message: `Auth profile name ${JSON.stringify(profileId)} is not usable as written; use ${usable}.` };
  await expect(store.saveProfile({ profileId, storageState: { cookies: [], origins: [] } })).rejects.toMatchObject(refused);
  await expect(store.saveProfileFromPath({ profileId, sourceStorageStatePath: 'missing.json' })).rejects.toMatchObject(refused);
  await expect(store.loadProfile(profileId)).rejects.toMatchObject(refused);
  await expect(store.initializeSessionStorageFromProfile({ profileId, runId: 'run' })).rejects.toMatchObject(refused);
  expect((await store.loadProfile(usable)).storageState).toEqual(state);
});

it.skipIf(process.platform === 'win32')('makes new folders with the given mode and leaves existing ones alone', async () => {
  await mkdir(path.join(repoRoot, 'shared'));
  const before = (await stat(path.join(repoRoot, 'shared'))).mode;
  await safeDirectory(repoRoot, 'shared/private/member', 0o700);
  expect((await stat(path.join(repoRoot, 'shared'))).mode).toBe(before);
  for (const folder of ['shared/private', 'shared/private/member']) expect((await stat(path.join(repoRoot, folder))).mode & 0o777).toBe(0o700);
});
