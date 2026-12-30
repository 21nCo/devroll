import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../src/storage/index.js';
import type { SessionStateLike } from '../../src/session-reporter/report-json.js';
import { ReportService } from '../../src/core/report-service.js';
import { FLOW_ASSERTION_SINK } from '../../src/contracts/flow-expect.js';

async function fixture(legacyNetworkEvents: unknown[] = [], {
  includeChromiumFailure = false, partial = false, includeUnavailableOutcome = false,
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'probe-report-stream-'));
  const artifactRoot = '.artifacts/runs/run_test';
  const events = `${artifactRoot}/events`;
  await mkdir(path.join(root, events), { recursive: true });
  const session: SessionStateLike = { sessionId: 'sess_test', runId: 'run_test', mode: 'debug', browser: 'chromium', artifactRoot,
    startedAt: '2026-01-01T00:00:00Z', status: 'stopped', deterministic: {}, artifacts: {
      manifestPath: `${artifactRoot}/session.json`, consoleSinkPath: `${events}/console.ndjson`,
      networkSinkPath: `${events}/network.ndjson`, pageErrorSinkPath: `${events}/page.ndjson`,
      devServerStdoutSinkPath: `${events}/stdout.ndjson`, devServerStderrSinkPath: `${events}/stderr.ndjson`,
    } };
  await writeFile(path.join(root, session.artifacts.manifestPath), JSON.stringify({ ...session, schemaVersion: '1.0.0', password: randomUUID() }));
  const write = async (name: string, rows: unknown[]) => writeFile(path.join(root, events, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await write('actions.ndjson', [{ action: 'click', query: 'Submit order' }]);
  await write('console.ndjson', [{ text: 'First 文', password: randomUUID(), path: '.artifacts/auth-profiles/demo/storage-state.json' }, { text: 'Cannot read properties of undefined (reading "user")' }]);
  await write('console-0002.ndjson', [{ text: 'Cannot read properties of undefined (reading "plan")' }, { text: 'Bearer sample-token', nested: ['.artifacts/auth-profiles/demo/storage-state.json', 'safe'] }]);
  const networkRequest = {
    ts: session.startedAt, source: 'browser', type: 'network-request',
    startedAt: session.startedAt, durationMs: 0, method: 'POST', resourceType: 'fetch',
    url: 'https://example.invalid/order/submit', pageUrl: 'https://example.invalid/order',
  };
  await write('network.ndjson', [
    ...legacyNetworkEvents,
    { ...networkRequest, status: 201 },
    { method: 'POST', url: networkRequest.url, type: 'response-failure', status: 404, headers: { Authorization: `Bearer ${randomUUID()}` } },
  ]);
  await write('network-0002.ndjson', [
    { ...networkRequest, status: 404 },
    { ...networkRequest, failureText: 'fixture request failed' },
    { type: 'request-failed', url: networkRequest.url },
    { type: 'response-failure', status: 503 },
    { ...networkRequest, status: 503, interrupted: true, failureText: 'fixture capture ended' },
    ...(includeChromiumFailure ? [{
      ...networkRequest, captureSource: 'chromium-cdp', url: 'ws://example.invalid/updates',
      method: 'GET', resourceType: 'websocket', status: 403, failureText: 'WebSocket handshake returned HTTP 403',
    }] : []),
    ...(includeUnavailableOutcome ? [{
      ...networkRequest, captureSource: 'chromium-cdp', url: 'https://example.invalid/worker/favicon.ico',
      method: 'GET', resourceType: 'script', responseBodySize: 37, outcomeUnavailable: true,
    }] : []),
    ...(partial ? [{
      ts: session.startedAt, source: 'browser', type: 'network-capture-partial',
      reason: 'chromium-target-setup-failed', targetType: 'iframe',
    }] : []),
  ]);
  await write('page.ndjson', [{ message: 'Cannot read properties of undefined (reading "another")' }]);
  await write('stdout.ndjson', [{ line: 'ready', token: '[REDACTED]' }]);
  await write('stderr.ndjson', [{ line: 'error' }]);
  return { root, session };
}

describe('artifact-only reports', () => {
  const legacyFailure = { type: 'request-failed', url: 'https://example.invalid/legacy' };
  const legacyHttpError = { type: 'response-failure', url: 'https://example.invalid/legacy', status: 502 };

  it.each([
    { capture: 'current', legacyEvents: [], total: 4, failed: 1, httpErrors: 2 },
    { capture: 'mixed with legacy transport failures', legacyEvents: [legacyFailure], total: null, failed: 2, httpErrors: 2 },
    { capture: 'mixed with legacy HTTP errors', legacyEvents: [legacyHttpError], total: null, failed: 1, httpErrors: 3 },
    { capture: 'mixed with both legacy failure types', legacyEvents: [legacyFailure, legacyHttpError], total: null, failed: 2, httpErrors: 3 },
    { capture: 'mixed with legacy failures and a Chromium handshake rejection', legacyEvents: [legacyFailure, legacyHttpError],
      includeChromiumFailure: true, total: null, failed: 3, httpErrors: 4 },
    { capture: 'partial with a Chromium child target', legacyEvents: [], partial: true, total: null, failed: 1, httpErrors: 2 },
    { capture: 'partial with an unavailable Chromium outcome', legacyEvents: [], includeUnavailableOutcome: true,
      total: null, failed: 1, httpErrors: 2 },
  ])('matches full JSON and Markdown across rollover for $capture capture', async ({
    legacyEvents, total, failed, httpErrors, includeChromiumFailure = false, partial = false,
    includeUnavailableOutcome = false,
  }) => {
    // The outcome row still establishes partial capture if the sink ends before its companion marker.
    const { root, session } = await fixture(legacyEvents, { includeChromiumFailure, partial, includeUnavailableOutcome });
    const isPartial = partial || includeUnavailableOutcome;
    const interrupted = 1;
    try {
      const store = new ArtifactStore({ repoRoot: root });
      const service = new ReportService({ repoRoot: root, artifactStore: store });
      for (const format of ['json', 'markdown'] as const) {
        const full = await service.exportReport({ session, format });
        const expected = await readFile(path.join(root, full.reportPath), 'utf8');
        const streamed = await service.exportReportArtifact({ session, format });
        const actual = await readFile(path.join(root, streamed.reportPath), 'utf8');
        if (format === 'json') {
          const report = JSON.parse(actual);
          expect(report).toEqual(JSON.parse(expected));
          expect(report.eventIndex.console).toHaveLength(4);
          expect(report.hypotheses[0]).toMatchObject({
            hypothesisId: 'rh_submit_plan',
            evidenceEventIds: ['evt_console_3', `evt_network_${legacyEvents.length + 2}`],
          });
          expect(report.networkSummary).toEqual({
            total, failed, interrupted, httpErrors, sinkPath: session.artifacts.networkSinkPath,
            ...(isPartial ? { partial: true } : {}),
            ...(includeUnavailableOutcome ? { outcomeUnavailable: 1 } : {}),
          });
          const summary = report.networkSummary;
          expect(summary.total === null || summary.total >= Math.max(summary.failed + summary.interrupted, summary.httpErrors)).toBe(true);
        } else {
          expect(actual).toBe(expected);
          expect(actual).toContain(`- Total requests: ${total ?? 'unavailable'}\n- Transport and WebSocket handshake failures: ${failed}\n- Requests interrupted at capture end: ${interrupted}\n- HTTP responses with status 400 or more: ${httpErrors}\n`);
          expect(actual).toContain('[Network event log](<events/network.ndjson>)');
          expect(actual.includes('Capture is partial.')).toBe(isPartial);
          expect(actual.includes('1 request with outcome unavailable.')).toBe(includeUnavailableOutcome);
        }
        const metadata = Object.fromEntries(Object.entries(full).filter(([key]) => key !== 'reportData'));
        expect(streamed).toEqual(metadata);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('masks values in Markdown and keeps the lines and sections around them', async () => {
    const { root, session } = await fixture();
    try {
      const assertion = (stepIndex: number, expected: object, actual: unknown) => ({
        stepIndex, command: 'expect.network', passed: false, expected, actual,
        evidence: { checkpointId: `chk_${stepIndex}`, events: [{ relativePath: 'events/network.ndjson', lineNumber: stepIndex + 7 }] },
      });
      const rows = [
        assertion(0, { urlContains: 'authorization: "synthetic-a', min: 1 }, { text: 'authorization: [synthetic-b', count: 0 }),
        assertion(1, { authorization: { scheme: 'Digest', response: 'synthetic-c' }, min: 1 }, null),
        assertion(2, { first: 'password=', second: 'synthetic-d', min: 1 }, 'token=synthetic-e'),
      ];
      await writeFile(path.join(root, session.artifactRoot, 'events', `${FLOW_ASSERTION_SINK}.ndjson`), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
      const service = new ReportService({ repoRoot: root, artifactStore: new ArtifactStore({ repoRoot: root }) });
      const texts: string[] = [];
      for (const write of [service.exportReport.bind(service), service.exportReportArtifact.bind(service)]) {
        texts.push(await readFile(path.join(root, (await write({ session, format: 'markdown' })).reportPath), 'utf8'));
      }
      expect(texts[1]).toBe(texts[0]);
      expect(texts[0]).not.toContain('synthetic');
      expect(texts[0]).toContain([
        '    Expected: {"urlContains":"authorization: [REDACTED]","min":1}',
        '    Actual: {"text":"authorization: [REDACTED]","count":0}',
        '    Checkpoint: "chk_0"',
        '    Event: "events/network.ndjson":7',
      ].join('\n'));
      expect(texts[0]).toContain('    Expected: {"authorization":"[REDACTED]","min":1}\n    Actual: null\n    Checkpoint: "chk_1"\n');
      expect(texts[0]).toContain('    Expected: {"first":"password=[REDACTED]\n    Actual: "token=[REDACTED]\n    Checkpoint: "chk_2"\n');
      expect(texts[0]).toMatch(/\n## Checkpoints\n[^]*\n## Artifact References\n/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('preserves previous report and removes temporary output after malformed input', async () => {
    const { root, session } = await fixture();
    try {
      const store = new ArtifactStore({ repoRoot: root });
      const service = new ReportService({ repoRoot: root, artifactStore: store });
      const target = path.join(root, session.artifactRoot, 'report.json');
      await writeFile(target, 'previous');
      await writeFile(path.join(root, session.artifacts.networkSinkPath!), '{invalid\n');
      await expect(service.exportReportArtifact({ session, format: 'json' })).rejects.toThrow();
      expect(await readFile(target, 'utf8')).toBe('previous');
      expect((await readdir(path.dirname(target))).filter(name => name.includes('.tmp-'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('applies byte caps incrementally and removes temporary output on failure', async () => {
    const { root, session } = await fixture();
    try {
      const store = new ArtifactStore({ repoRoot: root, caps: { maxArtifactBytes: 100 } });
      const service = new ReportService({ repoRoot: root, artifactStore: store });
      await expect(service.exportReportArtifact({ session, format: 'json' })).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
      expect((await readdir(path.join(root, session.artifactRoot))).filter(name => name.includes('report.json'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('returns structured filesystem failures and removes abandoned temporary files', async () => {
    const { root, session } = await fixture();
    try {
      const store = new ArtifactStore({ repoRoot: root });
      const service = new ReportService({ repoRoot: root, artifactStore: store });
      const target = path.join(root, session.artifactRoot, 'report.json');
      await mkdir(target);
      await expect(service.exportReportArtifact({ session, format: 'json' })).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
      expect((await readdir(path.dirname(target))).filter(name => name.includes('.tmp-'))).toEqual([]);
      expect(await readdir(target)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});
