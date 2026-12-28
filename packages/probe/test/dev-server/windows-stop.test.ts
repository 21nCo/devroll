import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProcessError } from '@devroll/dev/processes';

import { DevServerManager } from '../../src/dev-server/dev-server-manager.js';
import { ArtifactStore } from '../../src/storage/index.js';

const { spawn, stopProcessGroup, birthSignature } = vi.hoisted(() => ({
  spawn: vi.fn(), stopProcessGroup: vi.fn(), birthSignature: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn }));
vi.mock('@devroll/dev/processes', async importOriginal => ({
  ...await importOriginal<typeof import('@devroll/dev/processes')>(), stopProcessGroup, startedProcessBirthSignature: birthSignature,
}));

const pid = 12345;
const actualPlatform = process.platform;
let root: string;
let manager: DevServerManager;
let child: EventEmitter & { pid: number; exitCode: number | null; signalCode: null; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };

function close() {
  child.exitCode = 1;
  child.stdout.end();
  child.stderr.end();
  child.emit('exit', 1, null);
  child.emit('close', 1, null);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'probe-windows-stop-'));
  child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
  spawn.mockReturnValue(child);
  // Never send a real signal to the fixture PID, even if it happens to exist.
  const realKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (Math.abs(target) !== pid) return realKill(target, signal);
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('ready')));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  manager = new DevServerManager({ repoRoot: root, artifactStore: new ArtifactStore({ repoRoot: root }), shutdownTimeoutMs: 100 });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: actualPlatform, configurable: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function start() {
  const started = manager.startSession({
    sessionId: 'session', runId: 'run', mode: 'mixed', browser: 'chromium',
    deterministic: {
      enabled: true, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC',
      colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
    },
    devServer: { mode: 'spawn', name: 'web', command: 'test-server', cwd: '.', url: 'http://127.0.0.1:1', readyPattern: 'Local: (https?://\\S+)', timeoutMs: 5000, envAllowlist: [] },
  });
  child.stdout.write('Local: http://127.0.0.1:1\n');
  await started;
}
const manifest = async () => JSON.parse(await readFile(path.join(root, '.artifacts/runs/run/session.json'), 'utf8'));

function stopTree() {
  stopProcessGroup.mockImplementation(async (_owner, _label, _timeout, options) => {
    expect(options.ownGroup.leaderUnreaped()).toBe(true);
    close();
    expect(options.ownGroup.leaderUnreaped()).toBe(false);
  });
}
const ownGroup = { leaderUnreaped: expect.any(Function) };

it('stops the whole process tree of a live session on Windows', async () => {
  birthSignature.mockResolvedValue('test:leader');
  stopTree();
  await start();
  await manager.stopSession('session');
  expect(stopProcessGroup).toHaveBeenCalledExactlyOnceWith({ pid, birthSignature: 'test:leader' }, 'Dev server', 100, { ownGroup });
  expect(child.kill).not.toHaveBeenCalled();
  expect(await manifest()).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
});

it('stops the tree through the live child when a start fails before its identity is known', async () => {
  birthSignature.mockResolvedValue(undefined);
  stopTree();
  await expect(start()).rejects.toThrow('the spawned process could not be identified');
  expect(stopProcessGroup).toHaveBeenCalledExactlyOnceWith({ pid }, 'Dev server', 100, { ownGroup });
  expect(child.kill).not.toHaveBeenCalled();
});

it('keeps the session open when the process tree could not be stopped', async () => {
  birthSignature.mockResolvedValue('test:leader');
  stopProcessGroup.mockRejectedValueOnce(new ProcessError('DEVFN_PROCESS_STOP_FAILED', 'Test stop failed'));
  await start();
  await expect(manager.stopSession('session')).rejects.toThrow('Dev server PID 12345 did not exit after SIGKILL.');
  expect(await manifest()).not.toHaveProperty('endedAt');

  stopProcessGroup.mockImplementation(async () => { close(); });
  await manager.stopSession('session');
  expect(await manifest()).toMatchObject({ status: 'completed' });
});
