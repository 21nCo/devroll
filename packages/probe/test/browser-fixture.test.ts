import { expect, it, vi } from 'vitest';

import { startRecordedBrowserFixture } from './browser-fixture.js';

it.each([
  { title: 'stops the fixture server when the browser does not start', stopFailure: undefined },
  { title: 'keeps the browser startup error alongside a server cleanup failure', stopFailure: new Error('Test server did not stop cleanly.') },
])('$title', async ({ stopFailure }) => {
  const failure = new Error('Test browser did not start.');
  const stopSession = vi.fn(async () => { if (stopFailure) throw stopFailure; });
  const markFailed = vi.fn(async () => {});
  const fixture = {
    devServerManager: { startSession: async () => ({ artifactRoot: '.artifacts/runs/test', resolvedUrl: 'http://127.0.0.1:1' }), stopSession },
    browserRunner: { startSession: async () => { throw failure; } },
    sessionManager: { initialize: async () => {}, markFailed },
  } as unknown as Parameters<typeof startRecordedBrowserFixture>[0];
  const input = { sessionId: 'test-session', runId: 'test-run', command: 'true', url: 'http://127.0.0.1:1', deterministic: {} };
  const startup = startRecordedBrowserFixture(fixture, input as Parameters<typeof startRecordedBrowserFixture>[1], 'debug');
  if (stopFailure) await expect(startup).rejects.toMatchObject({ errors: [failure, stopFailure], cause: failure });
  else await expect(startup).rejects.toBe(failure);
  expect(stopSession).toHaveBeenCalledExactlyOnceWith('test-session', { failed: true });
  expect(markFailed).toHaveBeenCalledExactlyOnceWith('test-session');
});
