import { expect, it } from 'vitest';
import { createRunManifest, type RunManifest } from '../../src/contracts/manifests.js';

it('preserves both legacy and identified dev-server records in schema 1.0', () => {
  const devServer = { mode: 'spawn', name: 'web', url: 'http://127.0.0.1:1', pid: 12345 } as const;
  const run: Omit<RunManifest, 'schemaVersion'> = {
    sessionId: 'session',
    runId: 'run',
    mode: 'debug',
    browser: 'chromium',
    artifactRoot: '.artifacts/runs/run',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    deterministic: {
      enabled: true, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC',
      colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
    },
    devServer,
  };

  expect(JSON.parse(JSON.stringify(createRunManifest(run)))).toEqual({ ...run, schemaVersion: '1.0' });
  const identified = { ...run, devServer: { ...devServer, birthSignature: 'test:process-start' } };
  expect(JSON.parse(JSON.stringify(createRunManifest(identified)))).toEqual({ ...identified, schemaVersion: '1.0' });
});
