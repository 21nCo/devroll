import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';

export const fixtureSourceRoot = fileURLToPath(new URL('../', import.meta.url));

/** Keep test artifacts and their ownership/accounting registries in one disposable generation. */
export async function createFixtureRepository(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-test-repository-'));
  try {
    await cp(path.join(fixtureSourceRoot, 'test', 'fixtures'), path.join(root, 'test', 'fixtures'), { recursive: true });
    // Fixture configs import defineConfig from the checked-out contracts package.
    // Keep that code reference while all mutable fixture state lives under root.
    await symlink(path.join(fixtureSourceRoot, 'src'), path.join(root, 'src'), 'dir');
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  afterAll(() => rm(root, { recursive: true, force: true }));
  return root;
}
