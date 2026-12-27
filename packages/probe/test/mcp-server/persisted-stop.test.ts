import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { createRunManifest } from '../../src/contracts/manifests.js';
import { ProbefnRuntime, stopSession } from '../../src/mcp-server/index.js';

const { processGroupStatus, stopProcessGroup } = vi.hoisted(() => ({
  processGroupStatus: vi.fn(),
  stopProcessGroup: vi.fn(),
}));

vi.mock('@devroll/dev/processes', async importOriginal => ({
  ...await importOriginal<typeof import('@devroll/dev/processes')>(),
  processGroupStatus, stopProcessGroup,
}));

const pid = 12345;
const signature = 'test:original';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

async function persistedSession(birthSignature?: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-persisted-stop-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const runtime = new ProbefnRuntime(root);
  const { artifactStore, sessionManager } = runtime.createScope();
  const paths = artifactStore.getRunPaths('run');
  const manifest = createRunManifest({
    sessionId: 'session',
    runId: 'run',
    mode: 'debug',
    browser: 'chromium',
    deterministic: {
      enabled: true, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC',
      colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
    },
    artifactRoot: paths.runRoot,
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    devServer: {
      mode: 'spawn', name: 'web', url: 'http://127.0.0.1:1', pid,
      ...(birthSignature ? { birthSignature } : {}),
    },
  });
  await artifactStore.writeRunManifest(manifest.runId, manifest);
  await sessionManager.initialize({ ...manifest, manifestPath: paths.sessionManifestPath });
  await sessionManager.markRunning(manifest.sessionId);

  // Never send a real signal to a fixture PID, even if it happens to exist.
  const realKill = process.kill.bind(process);
  const signals = vi.fn<(signal: number | NodeJS.Signals | undefined) => boolean>().mockReturnValue(true);
  vi.spyOn(process, 'kill').mockImplementation((target, signal) =>
    Math.abs(target) === pid ? signals(signal) : realKill(target, signal));
  return {
    runtime, signals,
    manifestPath: path.join(root, paths.sessionManifestPath),
    state: () => sessionManager.read(manifest.sessionId),
    manifest: async () => JSON.parse(await readFile(path.join(root, paths.sessionManifestPath), 'utf8')),
  };
}

it('finalizes a session whose recorded PID was reused without sending a signal', async () => {
  const fixture = await persistedSession(signature);
  processGroupStatus.mockResolvedValue('identity-mismatch');

  await expect(stopSession(fixture.runtime, 'session')).resolves.toMatchObject({ ok: true, data: { status: 'completed' } });
  expect(stopProcessGroup).not.toHaveBeenCalled();
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(await fixture.state()).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
  expect(await fixture.manifest()).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
});

it('refuses an unverified identity and leaves the records open', async () => {
  const fixture = await persistedSession(signature);
  processGroupStatus.mockResolvedValue('unverified');

  await expect(stopSession(fixture.runtime, 'session')).rejects.toThrow(/stale.*12345.*could not be verified/i);
  expect(stopProcessGroup).not.toHaveBeenCalled();
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(await fixture.state()).toMatchObject({ status: 'running' });
  expect(await fixture.manifest()).not.toHaveProperty('endedAt');
});

it('reports a legacy PID as stale and leaves the records open', async () => {
  const fixture = await persistedSession();

  await expect(stopSession(fixture.runtime, 'session')).rejects.toThrow(/stale.*12345/i);
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(await fixture.state()).toMatchObject({ status: 'running' });
  expect(await fixture.manifest()).not.toHaveProperty('endedAt');
});

it('returns a completed legacy session on a second stop', async () => {
  const fixture = await persistedSession();
  const endedAt = '2026-01-01T00:01:00.000Z';
  await writeFile(fixture.manifestPath, JSON.stringify({ ...await fixture.manifest(), status: 'completed', endedAt }));

  await expect(stopSession(fixture.runtime, 'session')).resolves.toMatchObject({ ok: true, data: { status: 'completed' } });
  expect(processGroupStatus).not.toHaveBeenCalled();
  expect(fixture.signals).not.toHaveBeenCalled();
});

it('finalizes a confirmed-gone process without sending a signal', async () => {
  const fixture = await persistedSession(signature);
  processGroupStatus.mockResolvedValue('exited');

  await expect(stopSession(fixture.runtime, 'session')).resolves.toMatchObject({ ok: true, data: { status: 'completed' } });
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(await fixture.manifest()).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
});

it('stops a matching process and waits for disappearance before finalizing', async () => {
  const fixture = await persistedSession(signature);
  let confirmExit!: () => void;
  const confirmed = new Promise<void>(resolve => { confirmExit = resolve; });
  processGroupStatus.mockResolvedValue('running');
  stopProcessGroup.mockReturnValue(confirmed);

  const stopped = expect(stopSession(fixture.runtime, 'session')).resolves.toMatchObject({ ok: true, data: { status: 'completed' } });
  try {
    await vi.waitFor(() => expect(stopProcessGroup).toHaveBeenCalledExactlyOnceWith({ pid, birthSignature: signature }, 'Dev server', 1000));
    expect(await fixture.manifest()).not.toHaveProperty('endedAt');
    expect(await fixture.state()).toMatchObject({ status: 'running' });
  } finally {
    confirmExit();
    await stopped;
  }
  expect(await fixture.state()).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
});

it('rejects the manifest of another run before consulting its PID', async () => {
  const fixture = await persistedSession(signature);
  await writeFile(fixture.manifestPath, JSON.stringify({ ...await fixture.manifest(), runId: 'other-run' }));

  await expect(stopSession(fixture.runtime, 'session')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
  expect(processGroupStatus).not.toHaveBeenCalled();
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(await fixture.state()).toMatchObject({ status: 'running' });
});

it.skipIf(process.platform === 'win32')('refuses to stop through a linked manifest', async () => {
  const fixture = await persistedSession(signature);
  await rename(fixture.manifestPath, fixture.manifestPath + '.copy');
  await symlink('session.json.copy', fixture.manifestPath);

  await expect(stopSession(fixture.runtime, 'session')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
  expect(processGroupStatus).not.toHaveBeenCalled();
  expect(fixture.signals).not.toHaveBeenCalled();
});
