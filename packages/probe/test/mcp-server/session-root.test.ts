import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createRunManifest } from '../../src/contracts/manifests.js';
import type { SessionManager } from '../../src/core/session-manager.js';
import { getConsoleEvents, ProbefnRuntime, stopSession } from '../../src/mcp-server/index.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'probe-session-root-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function stored(runtime: ProbefnRuntime, artifactRoot: string) {
  const { artifactStore, sessionManager } = runtime.createScope(artifactRoot);
  const runId = `run-${artifactRoot}`;
  const paths = artifactStore.getRunPaths(runId);
  const manifest = createRunManifest({
    sessionId: 'same', runId, mode: 'debug', browser: 'chromium', artifactRoot: paths.runRoot, status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    deterministic: {
      enabled: true, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC',
      colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
    },
  });
  await artifactStore.writeRunManifest(runId, manifest);
  await sessionManager.initialize({ ...manifest, manifestPath: paths.sessionManifestPath });
  await sessionManager.markRunning('same');
  return async () => (await sessionManager.read('same')).status;
}

it('keeps the last listing when an earlier read finishes after it', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  let hold = false;
  class SlowRuntime extends ProbefnRuntime {
    protected override async readSession(manager: SessionManager, sessionId: string) {
      const session = await super.readSession(manager, sessionId);
      if (hold) { hold = false; reading(); await held; }
      return session;
    }
  }
  const runtime = new SlowRuntime(root);
  const first = await stored(runtime, 'first');
  const second = await stored(runtime, 'second');
  runtime.bindListedSession('same', 'first');
  hold = true;
  const read = getConsoleEvents(runtime, 'same');
  await started;
  runtime.bindListedSession('same', 'second');
  release();
  await read;
  await stopSession(runtime, 'same');
  expect([await first(), await second()]).toEqual(['running', 'completed']);
});

it('retries the stop of a failed start in its own root, not in a listed one', async () => {
  const runtime = new ProbefnRuntime(root);
  const listed = await stored(runtime, 'listed');
  runtime.bindListedSession('same', 'listed');
  const stop = vi.spyOn(runtime.createScope('started').devServerManager, 'stopSession').mockResolvedValue();
  const other = vi.spyOn(runtime.createScope('listed').devServerManager, 'stopSession');
  // The start holds the session but never wrote a record.
  const result = await runtime.withSessionOperation('same', () => stopSession(runtime, 'same'), { artifactRoot: 'started', runId: 'new-run' });
  expect(result).toMatchObject({ ok: true, data: { sessionId: 'same', status: 'failed' } });
  expect(stop).toHaveBeenCalledExactlyOnceWith('same', { failed: true });
  expect(other).not.toHaveBeenCalled();
  expect(await listed()).toBe('running');
});
