import { mkdtemp, rm, readdir, unlink, writeFile, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { SessionOwnership } from '../../src/storage/session-ownership.js';

it('rejects a second native owner, survives killed-owner recovery, and fences run aliases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const modulePath = path.resolve('dist/storage/session-ownership.js');
  const args = { repoRoot: root, artifactRoot: '.artifacts', sessionId: 'one', runId: 'run' };
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {SessionOwnership} from ${JSON.stringify(modulePath)}; const ownership=await SessionOwnership.acquire(${JSON.stringify(args)}); process.stdout.write('owned\\n'); setInterval(()=>ownership.assertOwned(),100);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics += data; });
  try {
    const ready = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), once(child, 'exit').then(() => { throw new Error(diagnostics); })]);
    expect(ready).toBe('owned\n');
    await expect(SessionOwnership.acquire(args)).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    await expect(SessionOwnership.acquire({ ...args, sessionId: 'two' })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    const alias = path.join(root, 'alias'); await symlink(root, alias);
    await expect(SessionOwnership.acquire({ ...args, repoRoot: alias })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    child.kill('SIGKILL'); await once(child, 'exit');
    const recovered = await SessionOwnership.acquire(args);
    recovered.assertOwned(); recovered.release();
    expect(() => recovered.assertOwned()).toThrow('released');
    expect((await readdir(path.join(root, '.artifacts/.ownership'))).filter(name => name.endsWith('.sqlite'))).toHaveLength(3);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['unlink', 'replace'] as const)('fails closed after lock slot %s instead of forking authority', async (operation) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const args = { repoRoot: root, artifactRoot: '.artifacts', sessionId: 'one', runId: 'run' };
  const owner = await SessionOwnership.acquire(args);
  try {
    const directory = await realpath(path.join(root, '.artifacts/.ownership'));
    const name = (await readdir(directory)).find(name => name !== 'registry.sqlite' && name.endsWith('.sqlite'))!;
    const filename = path.join(directory, name);
    await unlink(filename);
    if (operation === 'replace') await writeFile(filename, '');
    expect(() => owner.assertOwned()).toThrow(/disappeared|replaced/);
    await expect(SessionOwnership.acquire(args)).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
    owner.release();
    await expect(SessionOwnership.acquire(args)).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
  } finally { owner.release(); await rm(root, { recursive: true, force: true }); }
});

it('unwinds partial acquisition without blocking an independent session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const args = { repoRoot: root, artifactRoot: '.artifacts', sessionId: 'same', runId: 'first' };
  const owner = await SessionOwnership.acquire(args);
  try {
    await expect(SessionOwnership.acquire({ ...args, runId: 'second' })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    const independent = await SessionOwnership.acquire({ ...args, sessionId: 'other', runId: 'second' });
    independent.release();
  } finally { owner.release(); await rm(root, { recursive: true, force: true }); }
});

it('persists a configurable finite slot budget and permits explicit capacity expansion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const args = { repoRoot: root, artifactRoot: '.artifacts', sessionId: 'one', runId: 'one' };
  try {
    (await SessionOwnership.acquire({ ...args, maxOwnershipSlots: 2 })).release();
    await expect(SessionOwnership.acquire({ ...args, sessionId: 'two', runId: 'two' })).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
    (await SessionOwnership.acquire({ ...args, sessionId: 'two', runId: 'two', maxOwnershipSlots: 4 })).release();
    (await SessionOwnership.acquire(args)).release();
    await expect(SessionOwnership.acquire({ ...args, maxOwnershipSlots: 2 })).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
    await expect(SessionOwnership.acquire({ ...args, maxOwnershipSlots: 1 })).rejects.toMatchObject({ code: 'E_CONFIG_INVALID' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('keeps a limit of 256 that the project set itself', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const args = { repoRoot: root, artifactRoot: '.artifacts', sessionId: 'one', runId: 'one' };
  try {
    (await SessionOwnership.acquire(args)).release();
    (await SessionOwnership.acquire({ ...args, maxOwnershipSlots: 256 })).release();
    for (let index = 0; index < 2; index++) (await SessionOwnership.acquire(args)).release();
    const registry = new DatabaseSync(path.join(root, '.artifacts/.ownership/registry.sqlite'));
    expect(registry.prepare('SELECT max_slots FROM limits').get()).toEqual({ max_slots: 256 });
    registry.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('admits a session after the first 128 of a project that stores the earlier default limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-'));
  const args = { repoRoot: root, artifactRoot: '.artifacts' };
  try {
    (await SessionOwnership.acquire({ ...args, sessionId: 's0', runId: 'r0' })).release();
    const directory = path.join(root, '.artifacts/.ownership');
    const registry = new DatabaseSync(path.join(directory, 'registry.sqlite'));
    registry.exec('UPDATE limits SET max_slots=256; PRAGMA user_version=0');
    registry.close();
    for (let index = 1; index <= 128; index++) (await SessionOwnership.acquire({ ...args, sessionId: `s${index}`, runId: `r${index}` })).release();
    // Every lock stays, and a removed one is still refused.
    const locks = (await readdir(directory)).filter(name => name !== 'registry.sqlite' && name.endsWith('.sqlite'));
    expect(locks).toHaveLength(258);
    await unlink(path.join(directory, locks[0]!));
    const refused: unknown[] = [];
    for (let index = 0; index <= 128; index++) {
      await SessionOwnership.acquire({ ...args, sessionId: `s${index}`, runId: `r${index}` }).then(owner => owner.release(), error => refused.push(error));
    }
    expect(refused).toMatchObject([{ code: 'E_STORAGE_WRITE_FAILED', message: 'Registered ownership lock was removed or replaced; refusing to fork authority.' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
