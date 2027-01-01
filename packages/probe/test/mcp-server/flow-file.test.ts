import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

it('loads a flow through a link to a file of the repository', async () => {
  await symlink(path.join(repoRoot, 'flows'), path.join(repoRoot, 'linked'), 'junction');
  expect(await new ProbefnRuntime(repoRoot).loadBrowserFlow('linked/flow.json')).toMatchObject({ steps: [{ command: 'report.export' }] });
});

it('names a flow file whose links form a loop', async () => {
  const filename = path.join('flows', 'loop.json');
  await symlink('loop.json', path.join(repoRoot, filename), 'file');
  await expect(new ProbefnRuntime(repoRoot).loadBrowserFlow(filename)).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: `Flow file ${filename} cannot be opened: symbolic links form a loop.`,
  });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says that a flow file cannot be opened without the right to read it', async () => {
  await chmod(path.join(repoRoot, 'flows/flow.json'), 0o000);
  await expect(new ProbefnRuntime(repoRoot).loadBrowserFlow('flows/flow.json')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: `Flow file ${path.join('flows', 'flow.json')} cannot be opened: permission denied.`,
  });
});

it('refuses an unknown action of a later step when it reads the flow', async () => {
  await writeFile(path.join(repoRoot, 'flows/flow.json'), JSON.stringify({ version: 1, steps: [
    { command: 'page.open', url: 'https://test.local/' }, { command: 'page.act', action: 'not visible', selector: '#absent' },
  ] }));
  await expect(new ProbefnRuntime(repoRoot).loadBrowserFlow('flows/flow.json')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: 'Invalid step 2 (page.act). Unknown action not visible. Known actions: click, fill, select, hover, press.',
  });
});

it.each([
  ['', 'Invalid step 1 (page.act). Unknown action "". Known actions: click, fill, select, hover, press.'],
  [undefined, 'Flow step page.act requires action and query or selector.'],
])('distinguishes action %j from a missing action', async (action, message) => {
  await writeFile(path.join(repoRoot, 'flows/flow.json'), JSON.stringify({ version: 1, steps: [
    { command: 'page.act', action, selector: '#absent' },
  ] }));
  await expect(new ProbefnRuntime(repoRoot).loadBrowserFlow('flows/flow.json')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message,
  });
});

it.each(['{ toString: null }', '&action [*action]'])('names the type of the action %s', async action => {
  await writeFile(path.join(repoRoot, 'flows/flow.yaml'), `version: 1\nsteps:\n  - command: page.act\n    action: ${action}\n    selector: '#absent'\n`);
  await expect(new ProbefnRuntime(repoRoot).loadBrowserFlow('flows/flow.yaml')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: expect.stringContaining('Unknown action of type object.'),
  });
});

it('refuses a flow behind a link that leaves the repository and keeps the error of a missing one', async () => {
  await symlink(path.join(parent, 'outside'), path.join(repoRoot, 'linked'), 'junction');
  const runtime = new ProbefnRuntime(repoRoot);
  await expect(runtime.loadBrowserFlow('linked/flow.json')).rejects.toMatchObject({
    code: 'E_CONFIG_INVALID', message: 'Flow files must be regular files within the repository root, or links to one.',
  });
  await expect(runtime.loadBrowserFlow('flows/absent.json')).rejects.toMatchObject({ code: 'ENOENT' });
});
