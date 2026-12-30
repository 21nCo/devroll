import { expect, it, vi } from 'vitest';

import { startRecordedBrowserFixture } from './browser-fixture.js';

it('stops the fixture server when the browser does not start', async () => {
  const failure = new Error('Test browser did not start.');
  const stopSession = vi.fn(async () => {});
  const fixture = {
    devServerManager: { startSession: async () => ({ artifactRoot: '.artifacts/runs/test', resolvedUrl: 'http://127.0.0.1:1' }), stopSession },
    browserRunner: { startSession: async () => { throw failure; } },
    sessionManager: { initialize: async () => {} },
  } as unknown as Parameters<typeof startRecordedBrowserFixture>[0];
  const input = { sessionId: 'test-session', runId: 'test-run', command: 'true', url: 'http://127.0.0.1:1', deterministic: {} };
  await expect(startRecordedBrowserFixture(fixture, input as Parameters<typeof startRecordedBrowserFixture>[1], 'debug')).rejects.toBe(failure);
  expect(stopSession).toHaveBeenCalledExactlyOnceWith('test-session');
});
