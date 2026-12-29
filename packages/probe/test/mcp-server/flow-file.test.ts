import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { ProbefnRuntime } from '../../src/mcp-server/server.js';

let parent: string;
let repoRoot: string;
const flow = JSON.stringify({ version: 1, steps: [{ command: 'report.export' }] });

beforeEach(async () => {
  parent = await mkdtemp(path.join(os.tmpdir(), 'probe-flow-file-'));
  repoRoot = path.join(parent, 'workspace');
  await mkdir(path.join(repoRoot, 'flows'), { recursive: true });
  await mkdir(path.join(parent, 'outside'));
  for (const folder of [path.join(repoRoot, 'flows'), path.join(parent, 'outside')]) await writeFile(path.join(folder, 'flow.json'), flow);
});
afterEach(async () => { await rm(parent, { recursive: true, force: true }); });

it('loads a flow of a repository that is reached through a link', async () => {
  const alias = path.join(parent, 'alias');
  await symlink(repoRoot, alias, 'junction');
  for (const root of [repoRoot, alias]) {
    expect(await new ProbefnRuntime(root).loadBrowserFlow('flows/flow.json')).toMatchObject({ steps: [{ command: 'report.export' }] });
  }
});

it('refuses a flow behind a link and keeps the error of a missing one', async () => {
  await symlink(path.join(parent, 'outside'), path.join(repoRoot, 'linked'), 'junction');
  const runtime = new ProbefnRuntime(repoRoot);
  await expect(runtime.loadBrowserFlow('linked/flow.json')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: 'Flow files must be regular files within the repository root, not links.',
  });
  await expect(runtime.loadBrowserFlow('flows/absent.json')).rejects.toMatchObject({ code: 'ENOENT' });
});
