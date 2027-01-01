import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach } from 'vitest';

import { BrowserRunner } from '../src/browser-runner/browser-runner.js';
import type { DeterministicSettings, SessionMode } from '../src/contracts/config.js';
import { SessionManager } from '../src/core/index.js';
import { DevServerManager } from '../src/dev-server/index.js';
import { ArtifactStore } from '../src/storage/index.js';

interface FixtureTarget {
  sessionId: string;
  runId: string;
  command: string;
  url: string;
}

interface FixtureSession extends FixtureTarget {
  deterministic: DeterministicSettings;
}

function createBrowserFixture(repoRoot: string, artifactRoot?: string) {
  const artifactStore = new ArtifactStore({ repoRoot, ...(artifactRoot ? { artifactRoot } : {}) });
  const devServerManager = new DevServerManager({ repoRoot, artifactStore });
  const browserRunner = new BrowserRunner({ repoRoot, artifactStore });
  return { artifactStore, devServerManager, browserRunner };
}

export function createRecordedBrowserFixture(repoRoot: string) {
  const fixture = createBrowserFixture(repoRoot);
  return {
    ...fixture,
    sessionManager: new SessionManager({ repoRoot, artifactStore: fixture.artifactStore }),
  };
}

type RecordedBrowserFixture = ReturnType<typeof createRecordedBrowserFixture>;

export async function startRecordedBrowserFixture(
  { devServerManager, browserRunner, sessionManager }: RecordedBrowserFixture,
  input: FixtureSession,
  mode: SessionMode,
) {
  const startedServer = await startFixtureServer(devServerManager, input, mode);
  await sessionManager.initialize({
    sessionId: input.sessionId,
    runId: input.runId,
    mode,
    browser: 'chromium',
    deterministic: input.deterministic,
    artifactRoot: startedServer.artifactRoot,
    startedAt: startedServer.startedAt,
    manifestPath: startedServer.manifestPath,
    resolvedUrl: startedServer.resolvedUrl,
    artifacts: {
      ...(startedServer.stdoutSinkPath ? { devServerStdoutSinkPath: startedServer.stdoutSinkPath } : {}),
      ...(startedServer.stderrSinkPath ? { devServerStderrSinkPath: startedServer.stderrSinkPath } : {}),
    },
  });

  const startedBrowser = await startFixtureBrowser(browserRunner, input, startedServer.resolvedUrl)
    .catch(error => failBrowserStartup(error, devServerManager, input.sessionId, sessionManager));
  await sessionManager.markRunning(input.sessionId, {
    artifacts: {
      consoleSinkPath: startedBrowser.sinkPaths.consoleSinkPath,
      pageErrorSinkPath: startedBrowser.sinkPaths.pageErrorSinkPath,
      networkSinkPath: startedBrowser.sinkPaths.networkSinkPath,
    },
  });
  return { startedServer, startedBrowser };
}

export async function completeRecordedBrowserFixture(
  { browserRunner, sessionManager, devServerManager }: RecordedBrowserFixture,
  sessionId: string,
): Promise<void> {
  const closedBrowser = await browserRunner.stopSession(sessionId);
  await sessionManager.markCompleted(sessionId, {
    artifacts: {
      tracePath: closedBrowser.tracePath,
    },
  });
  await devServerManager.stopSession(sessionId);
}

export function useEphemeralBrowserFixture(
  repoRoot: string,
  directoryPrefix: string,
  deterministic: DeterministicSettings,
) {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirectories.splice(0).map((directory) =>
        rm(path.resolve(repoRoot, '.artifacts-tests', path.basename(directory)), {
          recursive: true,
          force: true,
        }),
      ),
    );
  });

  return async function createEphemeralContext(target: FixtureTarget) {
    const directory = await mkdtemp(path.join(repoRoot, directoryPrefix));
    tempDirectories.push(directory);
    const fixture = createBrowserFixture(repoRoot, `.artifacts-tests/${path.basename(directory)}`);
    const { devServerManager, browserRunner } = fixture;
    const input = { ...target, deterministic };

    const startedServer = await startFixtureServer(devServerManager, input, 'debug');
    const startedBrowser = await startFixtureBrowser(browserRunner, input, startedServer.resolvedUrl)
      .catch(error => failBrowserStartup(error, devServerManager, input.sessionId));

    return { ...fixture, startedBrowser, startedServer };
  };
}

async function failBrowserStartup(
  error: unknown, devServerManager: DevServerManager, sessionId: string, sessionManager?: SessionManager,
): Promise<never> {
  const errors = [error];
  try { await devServerManager.stopSession(sessionId, { failed: true }); }
  catch (stopError) { errors.push(stopError); }
  try { await sessionManager?.markFailed(sessionId); }
  catch (stateError) { errors.push(stateError); }
  if (errors.length > 1) throw new AggregateError(errors, 'Browser fixture startup and cleanup failed.', { cause: error });
  throw error;
}

function startFixtureServer(
  devServerManager: DevServerManager,
  input: FixtureSession,
  mode: SessionMode,
) {
  return devServerManager.startSession({
    sessionId: input.sessionId,
    runId: input.runId,
    mode,
    browser: 'chromium',
    deterministic: input.deterministic,
    devServer: {
      mode: 'spawn',
      name: 'web',
      command: input.command,
      cwd: '.',
      url: input.url,
      readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)',
      timeoutMs: 5000,
      envAllowlist: [],
    },
  });
}

function startFixtureBrowser(browserRunner: BrowserRunner, input: FixtureSession, initialUrl: string) {
  return browserRunner.startSession({
    sessionId: input.sessionId,
    runId: input.runId,
    browser: 'chromium',
    deterministic: input.deterministic,
    initialUrl,
    trace: {
      enabled: false,
    },
  });
}
