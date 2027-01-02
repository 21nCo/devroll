import { createFixtureRepository } from '../repository.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { createRunManifest, type DeterministicSettings } from '../../src/contracts/index.js';
import { createCheckpoint, ReportService, SessionManager } from '../../src/core/index.js';
import { ArtifactStore } from '../../src/storage/index.js';
import { buildReportJson } from '../../src/session-reporter/report-json.js';

import { resetReportRun, writeEvents } from '../run-fixtures.js';

const projectRoot = await createFixtureRepository();

const deterministic: DeterministicSettings = {
  enabled: true,
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
  timezone: 'UTC',
  colorScheme: 'light',
  reducedMotion: 'reduce',
  animationPolicy: 'freeze',
  networkIdleMs: 250,
};

beforeAll(async () => {
  await Promise.all([
    resetReportRun(projectRoot, 'run_console_error', 'sess_console_error'),
    resetReportRun(projectRoot, 'run_unknown_failure', 'sess_unknown_failure'),
    resetReportRun(projectRoot, 'run_trace', 'sess_trace'),
    resetReportRun(projectRoot, 'run_trace_missing', 'sess_trace_missing'),
  ]);

  await seedSession({
    sessionId: 'sess_console_error',
    runId: 'run_console_error',
    url: 'http://127.0.0.1:4301/checkout',
    checkpointName: 'after-submit',
    checkpointIdNow: '2026-04-16T04:40:00Z',
    includeTrace: true,
    actionEvents: [
      {
        ts: '2026-04-16T04:40:01Z',
        source: 'framework',
        type: 'action',
        action: 'click',
        query: 'Submit order',
        targetElementId: 'el_submit_order_button',
        pageUrl: 'http://127.0.0.1:4301/checkout',
      },
    ],
    consoleEvents: [
      {
        ts: '2026-04-16T04:40:02Z',
        source: 'browser',
        type: 'console',
        level: 'error',
        text: 'TypeError: Cannot read properties of undefined (reading "plan")',
        pageUrl: 'http://127.0.0.1:4301/checkout',
      },
    ],
    networkEvents: [
      {
        ts: '2026-04-16T04:40:03Z',
        source: 'browser',
        type: 'response-failure',
        url: 'http://127.0.0.1:4301/api/orders/submit',
        method: 'POST',
        status: 500,
        statusText: 'Internal Server Error',
        resourceType: 'fetch',
        pageUrl: 'http://127.0.0.1:4301/checkout',
      },
    ],
  });

  await seedSession({
    sessionId: 'sess_unknown_failure',
    runId: 'run_unknown_failure',
    url: 'http://127.0.0.1:4302/unknown',
    checkpointName: 'unknown',
    checkpointIdNow: '2026-04-16T04:41:00Z',
    includeTrace: true,
    devServerStdoutEvents: [
      {
        ts: '2026-04-16T04:41:01Z',
        source: 'dev-server',
        stream: 'stdout',
        line: 'ready in 12 ms',
      },
    ],
  });

  await seedSession({
    sessionId: 'sess_trace',
    runId: 'run_trace',
    url: 'http://127.0.0.1:4303/trace',
    checkpointName: 'trace',
    checkpointIdNow: '2026-04-16T04:42:00Z',
    includeTrace: true,
  });

  await seedSession({
    sessionId: 'sess_trace_missing',
    runId: 'run_trace_missing',
    url: 'http://127.0.0.1:4304/trace-missing',
    checkpointName: 'trace-missing',
    checkpointIdNow: '2026-04-16T04:43:00Z',
    includeTrace: false,
    missingTraceReference: true,
  });
});

describe('session reporter', () => {
  it('exports a JSON report with evidence-backed hypotheses and artifact links', async () => {
    const sessionManager = createSessionManager();
    const exported = await sessionManager.exportReport({
      sessionId: 'sess_console_error',
      format: 'json',
    });

    expect(exported.reportPath).toBe('.artifacts/runs/run_console_error/report.json');
    expect(exported.tracePath).toBe('.artifacts/runs/run_console_error/browser.trace.zip');
    expect(exported.warnings).toEqual([]);
    expect(exported.reportData.hypotheses).toEqual([
      expect.objectContaining({
        hypothesisId: 'rh_submit_plan',
        confidence: 0.9,
        statement: 'The submit handler reads a missing plan object after the order form submit.',
        evidenceEventIds: ['evt_console_1', 'evt_network_1'],
      }),
    ]);
    expect(exported.reportData.unresolvedReason).toBeUndefined();
    expect(exported.reportData.networkSummary).toEqual({
      total: null, failed: 0, interrupted: 0, httpErrors: 1, sinkPath: '.artifacts/runs/run_console_error/events/network.ndjson',
    });
    expect(exported.reportData.tracePath).toBe('.artifacts/runs/run_console_error/browser.trace.zip');
    expect(exported.reportData.checkpointIndex).toEqual([
      expect.objectContaining({
        checkpointId: 'chk_after-submit',
      }),
    ]);
  });

  it('exports an unresolved JSON report instead of fabricating a root cause', async () => {
    const sessionManager = createSessionManager();
    const exported = await sessionManager.exportReport({
      sessionId: 'sess_unknown_failure',
      format: 'json',
    });

    expect(exported.reportPath).toBe('.artifacts/runs/run_unknown_failure/report.json');
    expect(exported.warnings).toEqual([]);
    expect(exported.reportData.hypotheses).toEqual([]);
    expect(exported.reportData.unresolvedReason).toBe('Insufficient evidence to assert a root cause.');
  });

  it('exports a markdown report with repository-relative artifact references', async () => {
    const sessionManager = createSessionManager();
    const exported = await sessionManager.exportReport({
      sessionId: 'sess_trace',
      format: 'markdown',
    });

    expect(exported.reportPath).toBe('.artifacts/runs/run_trace/report.md');
    expect(exported.includes).toEqual([
      'runMetadata',
      'checkpointIndex',
      'networkSummary',
      'findings',
      'regressions',
      'hypotheses',
      'artifactReferences',
    ]);
    expect(exported.warnings).toEqual([]);
  });

  it.each(['unregistered', 'missing', 'empty'] as const)('reports an unknown total when the network sink is %s', async (kind) => {
    const session = await createSessionManager().read('sess_trace');
    const artifacts = { ...session.artifacts };
    delete artifacts.networkSinkPath;
    const root = session.artifactRoot;
    const networkSinkPath = {
      unregistered: undefined,
      missing: `${root}/events/missing-network.ndjson`,
      empty: `${root}/events/network.ndjson`,
    }[kind];
    const { report } = await buildReportJson({
      repoRoot: projectRoot,
      session: { ...session, artifacts: { ...artifacts, ...(networkSinkPath ? { networkSinkPath } : {}) } },
    });
    const sinkPath = kind === 'empty' ? networkSinkPath : undefined;
    expect(report.networkSummary).toEqual({ total: null, failed: 0, interrupted: 0, httpErrors: 0, ...(sinkPath ? { sinkPath } : {}) });
    expect(report.artifactReferences.eventSinks.network).toBe(sinkPath);
  });

  it('reports missing trace artifacts explicitly', async () => {
    const sessionManager = createSessionManager();
    const exported = await sessionManager.exportReport({
      sessionId: 'sess_trace_missing',
      format: 'json',
    });

    expect(exported.reportPath).toBe('.artifacts/runs/run_trace_missing/report.json');
    expect(exported.tracePath).toBeNull();
    expect(exported.warnings).toEqual([
      'Trace artifact was not recorded for this run.',
    ]);
  });
});

it('artifact-only export preserves checkpoint/analyzer metadata and trace behavior', async () => {
  const manager = createSessionManager();
  const service = new ReportService({ repoRoot: projectRoot, artifactStore: new ArtifactStore({ repoRoot: projectRoot }) });
  for (const sessionId of ['sess_console_error', 'sess_unknown_failure', 'sess_trace', 'sess_trace_missing']) {
    const session = await manager.read(sessionId);
    for (const format of ['json', 'markdown'] as const) {
      const full = await service.exportReport({ session, format });
      const before = await readFile(path.join(projectRoot, full.reportPath), 'utf8');
      const streamed = await service.exportReportArtifact({ session, format });
      const after = await readFile(path.join(projectRoot, streamed.reportPath), 'utf8');
      expect(format === 'json' ? JSON.parse(after) : after).toEqual(format === 'json' ? JSON.parse(before) : before);
      const metadata = Object.fromEntries(Object.entries(full).filter(([key]) => key !== 'reportData'));
      expect(streamed).toEqual(metadata);
    }
  }
});

it('exports stored checks in both full and artifact-only reports', async () => {
  const sessionId = 'sess_assertions';
  await seedSession({
    sessionId, runId: 'run_assertions', url: 'http://127.0.0.1:4304/checks',
    checkpointName: 'assertions', checkpointIdNow: '2026-04-16T04:43:00Z', includeTrace: true,
  });
  const manager = createSessionManager();
  await manager.recordFlowAssertion(await manager.read(sessionId), {
    stepIndex: 2,
    command: 'expect.text',
    expected: { selector: 'h1', equals: 'Ready' },
    actual: '<img src="invalid">\n![image](invalid)',
    passed: false,
    evidence: { checkpointId: 'chk_failure-step-3' },
  });
  for (const format of ['json', 'markdown'] as const) {
    const full = await manager.exportReport({ sessionId, format });
    const before = await readFile(path.join(projectRoot, full.reportPath), 'utf8');
    const artifact = await manager.exportReportArtifact({ sessionId, format });
    const after = await readFile(path.join(projectRoot, artifact.reportPath), 'utf8');
    expect(artifact.includes).toContain('assertions');
    if (format === 'json') {
      expect(JSON.parse(after).assertions).toEqual(JSON.parse(before).assertions);
      expect(JSON.parse(after).assertions).toMatchObject([{ stepIndex: 2, actual: '<img src="invalid">\n![image](invalid)' }]);
    } else {
      expect(after).toContain('## Assertions');
      expect(after).toContain(`    Actual: ${JSON.stringify('<img src="invalid">\n![image](invalid)')}`);
    }
  }
});

it('keeps the measurement of an element whose name reads like a header, and masks a value in that name', async () => {
  const sessionId = 'sess_element_names';
  const names = ['Authorization: required', 'Authorization: ApiKey test-value-1', 'Password: required', 'Password: test-value-2'];
  await seedSession({
    sessionId, runId: 'run_element_names', url: 'http://127.0.0.1:4304/names', checkpointName: 'names', checkpointIdNow: '2026-04-16T04:44:00Z', includeTrace: true,
    layoutElements: names.map((name, index) => ({
      elementId: `el_${index}`, role: 'note', name, text: name, visible: true, disabled: false,
      bounds: { x: 0, y: index * 100, width: 1464, height: 50 }, selectorHints: {},
    })),
  });
  const manager = createSessionManager();
  for (const format of ['json', 'markdown'] as const) {
    const { reportPath } = await manager.exportReport({ sessionId, format });
    const report = await readFile(path.join(projectRoot, reportPath), 'utf8');
    for (const name of ['Authorization \\\\?\\[REDACTED\\\\?\\]', 'Password \\\\?\\[REDACTED\\\\?\\]']) {
      expect(report).toMatch(new RegExp(`${name} overflows the viewport by 24px at 1440px width\\.`));
    }
    expect(report).not.toMatch(/test.value/i);
  }
});

function createSessionManager(): SessionManager {
  const artifactStore = new ArtifactStore({
    repoRoot: projectRoot,
  });

  return new SessionManager({
    repoRoot: projectRoot,
    artifactStore,
  });
}

async function seedSession(input: {
  sessionId: string;
  runId: string;
  url: string;
  checkpointName: string;
  checkpointIdNow: string;
  includeTrace: boolean;
  missingTraceReference?: boolean;
  actionEvents?: Record<string, unknown>[];
  consoleEvents?: Record<string, unknown>[];
  pageErrorEvents?: Record<string, unknown>[];
  networkEvents?: Record<string, unknown>[];
  devServerStdoutEvents?: Record<string, unknown>[];
  devServerStderrEvents?: Record<string, unknown>[];
  layoutElements?: Record<string, unknown>[];
}): Promise<void> {
  const artifactStore = new ArtifactStore({
    repoRoot: projectRoot,
  });
  const sessionManager = new SessionManager({
    repoRoot: projectRoot,
    artifactStore,
  });
  const runPaths = artifactStore.getRunPaths(input.runId);

  if (input.includeTrace) {
    await artifactStore.writeArtifact(runPaths.tracePath, Buffer.from(`trace:${input.runId}`));
  }

  await artifactStore.writeRunManifest(
    input.runId,
    createRunManifest({
      sessionId: input.sessionId,
      runId: input.runId,
      mode: 'debug',
      browser: 'chromium',
      artifactRoot: runPaths.runRoot,
      startedAt: input.checkpointIdNow,
      endedAt: input.checkpointIdNow,
      status: 'completed',
      deterministic,
      devServer: {
        mode: 'spawn',
        name: 'web',
        url: input.url,
        resolvedUrl: input.url,
        readyPattern: 'Local:',
      },
    }),
  );

  await sessionManager.initialize({
    sessionId: input.sessionId,
    runId: input.runId,
    mode: 'debug',
    browser: 'chromium',
    deterministic,
    artifactRoot: runPaths.runRoot,
    startedAt: input.checkpointIdNow,
    manifestPath: runPaths.sessionManifestPath,
    resolvedUrl: input.url,
    artifacts: {
      tracePath: input.includeTrace
        ? runPaths.tracePath
        : input.missingTraceReference
          ? runPaths.tracePath
          : null,
      consoleSinkPath: runPaths.eventRoot + '/console.ndjson',
      pageErrorSinkPath: runPaths.eventRoot + '/page-errors.ndjson',
      networkSinkPath: runPaths.eventRoot + '/network.ndjson',
      devServerStdoutSinkPath: runPaths.devServerRoot + '/stdout.ndjson',
      devServerStderrSinkPath: runPaths.devServerRoot + '/stderr.ndjson',
    },
  });

  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.eventRoot, 'actions.ndjson'),
    input.actionEvents ?? [],
  );
  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.eventRoot, 'console.ndjson'),
    input.consoleEvents ?? [],
  );
  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.eventRoot, 'page-errors.ndjson'),
    input.pageErrorEvents ?? [],
  );
  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.eventRoot, 'network.ndjson'),
    input.networkEvents ?? [],
  );
  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.devServerRoot, 'stdout.ndjson'),
    input.devServerStdoutEvents ?? [],
  );
  await writeEvents(
    artifactStore,
    path.posix.join(runPaths.devServerRoot, 'stderr.ndjson'),
    input.devServerStderrEvents ?? [],
  );

  await createCheckpoint({
    repoRoot: projectRoot,
    artifactStore,
    sessionId: input.sessionId,
    runId: input.runId,
    browser: 'chromium',
    name: input.checkpointName,
    delta: {
      newConsoleErrors: 0,
      newPageErrors: 0,
      newNetworkFailures: 0,
    },
    includeStyles: true,
    includeTrace: input.includeTrace,
    tracePath: input.includeTrace ? runPaths.tracePath : null,
    source: {
      url: () => input.url,
      viewportSize: () => deterministic.viewport,
      screenshot: async () => Buffer.from(`png:${input.runId}`),
      domSnapshot: async () => ({ html: `<main data-run="${input.runId}">ok</main>` }),
      accessibilitySnapshot: async () => ({ snapshot: `- main "${input.runId}"` }),
      layoutSnapshot: async () => ({
        url: input.url,
        elements: input.layoutElements ?? [
          {
            elementId: 'el_submit_order_button',
            role: 'button',
            name: 'Submit order',
            text: 'Submit order',
            visible: true,
            disabled: false,
            bounds: { x: 24, y: 96, width: 180, height: 56 },
            selectorHints: {
              id: 'submit-order',
              testId: 'submit-order',
              role: 'button',
              name: 'Submit order',
            },
          },
        ],
      }),
      stylesSnapshot: async () => ({
        elements: [
          {
            role: 'button',
            name: 'Submit order',
            text: 'Submit order',
            id: 'submit-order',
            testId: 'submit-order',
            visible: true,
            bounds: { x: 24, y: 96, width: 180, height: 56 },
            clientWidth: 180,
            clientHeight: 56,
            scrollWidth: 180,
            scrollHeight: 56,
            color: 'rgb(255, 255, 255)',
            backgroundColor: 'rgb(0, 68, 204)',
            outlineStyle: 'solid',
            outlineWidth: '2px',
            outlineColor: 'rgb(10, 102, 255)',
            boxShadow: '0 0 0 3px rgb(10, 102, 255)',
            borderColor: 'rgb(0, 68, 204)',
            borderWidth: '0px',
            fontSize: '18px',
            lineHeight: '24px',
            whiteSpace: 'normal',
            overflowX: 'visible',
            overflowY: 'visible',
            textOverflow: 'clip',
            focusable: true,
            focusIndicatorVisible: true,
          },
        ],
      }),
    },
    now: () => input.checkpointIdNow,
  });

  await sessionManager.markCompleted(input.sessionId, {
    endedAt: input.checkpointIdNow,
    artifacts: {
      tracePath: input.includeTrace
        ? runPaths.tracePath
        : input.missingTraceReference
          ? runPaths.tracePath
          : null,
    },
  });
}
