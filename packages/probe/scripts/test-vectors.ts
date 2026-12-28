import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createSuccessEnvelope,
  createProbefnError,
  toErrorEnvelope,
  type JsonObject,
} from '../src/contracts/index.js';

type VectorId =
  | 'TV-CONFIG-001'
  | 'TV-SESSION-001'
  | 'TV-SESSION-002'
  | 'TV-BROWSER-001'
  | 'TV-ACTION-001'
  | 'TV-ACTION-002'
  | 'TV-ACTION-003'
  | 'TV-ACTION-004'
  | 'TV-CHECKPOINT-001'
  | 'TV-EVENT-001'
  | 'TV-DELTA-001'
  | 'TV-STORAGE-001'
  | 'TV-LIMITS-001'
  | 'TV-DESIGN-001'
  | 'TV-DESIGN-002'
  | 'TV-BASELINE-001'
  | 'TV-BASELINE-002'
  | 'TV-BASELINE-003'
  | 'TV-DEBUG-001'
  | 'TV-REPORT-001'
  | 'TV-AUTH-001'
  | 'TV-SECURITY-001'
  | 'TV-DETERMINISM-001'
  | 'TV-DETERMINISM-002'
  | 'TV-MCP-001'
  | 'TV-CLI-001'
  | 'TV-OBS-001'
  | 'TV-FIXTURE-001';

type FixtureName =
  | 'vite-healthy'
  | 'vite-hangs'
  | 'vite-ambiguous'
  | 'vite-overlay'
  | 'vite-auth'
  | 'vite-secret-leak'
  | 'vite-overflow'
  | 'vite-token-drift'
  | 'vite-regression'
  | 'vite-console-error';

interface VectorGroup {
  name: string;
  vectorIds: VectorId[];
  fixtures: FixtureName[];
  run: () => Promise<unknown>;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureFilter = getFixtureFilter(process.argv.slice(2));
const knownFixtures = new Set<FixtureName>([
  'vite-healthy',
  'vite-hangs',
  'vite-ambiguous',
  'vite-overlay',
  'vite-auth',
  'vite-secret-leak',
  'vite-overflow',
  'vite-token-drift',
  'vite-regression',
  'vite-console-error',
]);

async function main(): Promise<void> {
  try {
    if (fixtureFilter && !knownFixtures.has(fixtureFilter)) {
      throw createProbefnError({
        code: 'E_CONFIG_INVALID',
        message: `Unknown fixture ${fixtureFilter}.`,
        retryable: false,
      });
    }

    const groups = buildGroups();
    const selectedGroups =
      fixtureFilter
        ? groups.filter((group) => group.fixtures.includes(fixtureFilter))
        : groups;

    const passedVectors = new Set<VectorId>();
    const failures: Array<{ group: string; vectorIds: VectorId[]; detail: string }> = [];

    for (const group of selectedGroups) {
      try {
        await group.run();
        group.vectorIds.forEach((vectorId) => {
          passedVectors.add(vectorId);
        });
      } catch (error) {
        failures.push({
          group: group.name,
          vectorIds: group.vectorIds,
          detail: formatError(error),
        });
      }
    }

    // The aggregate vector passes only when the entire fixture suite passes.
    if (!fixtureFilter && failures.length === 0) passedVectors.add('TV-FIXTURE-001');

    const payload = createSuccessEnvelope({
      vectorsPassed: passedVectors.size,
      vectorsFailed: failures.reduce((count, failure) => count + failure.vectorIds.length, 0),
      vectors: Array.from(passedVectors).sort(),
      ...(fixtureFilter ? { fixture: fixtureFilter } : {}),
      ...(failures.length > 0
        ? {
            failures: failures.map((failure) => ({
              group: failure.group,
              vectorIds: failure.vectorIds,
              detail: failure.detail,
            })) as JsonObject[],
          }
        : {}),
    });

    const stream = failures.length > 0 ? process.stderr : process.stdout;
    stream.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(failures.length > 0 ? 1 : 0);
  } catch (error) {
    const envelope = toErrorEnvelope(error);
    process.stderr.write(`${JSON.stringify(envelope, null, 2)}\n`);
    process.exit(envelope.ok ? 0 : 2);
  }
}

function buildGroups(): VectorGroup[] {
  return [
    {
      name: 'contracts',
      vectorIds: ['TV-CONFIG-001'],
      fixtures: [],
      run: () => runVitest(['test/contracts']),
    },
    {
      name: 'dev-server',
      vectorIds: ['TV-SESSION-001', 'TV-SESSION-002'],
      fixtures: ['vite-healthy', 'vite-hangs'],
      run: () => runVitest(['test/dev-server']),
    },
    {
      name: 'browser-runner',
      vectorIds: [
        'TV-BROWSER-001',
        'TV-ACTION-001',
        'TV-ACTION-002',
        'TV-ACTION-003',
        'TV-ACTION-004',
      ],
      fixtures: ['vite-healthy', 'vite-ambiguous', 'vite-overlay'],
      run: () => runVitest(['test/browser-runner']),
    },
    {
      name: 'core',
      vectorIds: [
        'TV-CHECKPOINT-001',
        'TV-AUTH-001',
        'TV-DETERMINISM-002',
      ],
      fixtures: ['vite-healthy', 'vite-auth'],
      run: () => runVitest(['test/core']),
    },
    {
      name: 'storage',
      vectorIds: ['TV-STORAGE-001', 'TV-LIMITS-001'],
      fixtures: [],
      run: () => runVitest(['test/storage']),
    },
    {
      name: 'design-analyzers',
      vectorIds: ['TV-DESIGN-001', 'TV-DESIGN-002'],
      fixtures: ['vite-overflow', 'vite-token-drift'],
      run: () => runVitest(['test/analyzers']),
    },
    {
      name: 'visual-baselines',
      vectorIds: ['TV-BASELINE-001', 'TV-BASELINE-002', 'TV-BASELINE-003'],
      fixtures: ['vite-regression', 'vite-healthy'],
      run: () => runVitest(['test/visual-baselines']),
    },
    {
      name: 'session-reporter',
      vectorIds: ['TV-DEBUG-001', 'TV-REPORT-001', 'TV-OBS-001'],
      fixtures: ['vite-console-error', 'vite-healthy'],
      run: () => runVitest(['test/session-reporter']),
    },
    {
      name: 'mcp-server',
      vectorIds: ['TV-MCP-001'],
      fixtures: ['vite-console-error'],
      run: () => runVitest(['test/mcp-server']),
    },
    {
      name: 'cli',
      vectorIds: ['TV-CLI-001'],
      fixtures: ['vite-healthy'],
      run: () => runVitest(['test/cli']),
    },
    {
      name: 'cli-runtime-flows',
      vectorIds: ['TV-EVENT-001', 'TV-DELTA-001', 'TV-SECURITY-001'],
      fixtures: ['vite-console-error', 'vite-secret-leak'],
      run: runCliRuntimeFlows,
    },
    {
      name: 'deterministic-session-smoke',
      vectorIds: ['TV-DETERMINISM-001'],
      fixtures: ['vite-healthy'],
      run: () => withFixtureRepository(runDeterministicSmoke),
    },
  ];
}

async function runDeterministicSmoke(project: string): Promise<void> {
  let running = false;
  try {
    const started = await runProbe(project, [
      'session',
      'start',
      '--config',
      'test/fixtures/vite-healthy/devroll.probe.config.ts',
      '--mode',
      'visual-regression',
      '--browser',
      'chromium',
      '--json',
    ]);
    running = true;
    const payload = parseJsonDocument(started.stdout, started.stderr) as {
      ok: boolean;
      data?: {
        sessionId?: string;
        runId?: string;
        deterministic?: {
          enabled?: boolean;
          viewport?: { width?: number; height?: number };
        };
      };
    };

    if (!payload.ok) {
      throw new Error(`Expected deterministic session start to succeed: ${started.stdout || started.stderr}`);
    }

    if (payload.data?.sessionId !== 'sess_healthy' || payload.data?.runId !== 'run_healthy') {
      throw new Error(`Expected deterministic fixture session ids, received ${JSON.stringify(payload.data)}`);
    }

    if (
      payload.data?.deterministic?.enabled !== true ||
      payload.data?.deterministic?.viewport?.width !== 1440 ||
      payload.data?.deterministic?.viewport?.height !== 900
    ) {
      throw new Error(`Expected deterministic settings in session start output, received ${JSON.stringify(payload.data)}`);
    }
  } finally {
    if (running) await runProbe(project, ['session', 'stop', '--session', 'sess_healthy', '--json']);
    else await safeStopSession(project, 'sess_healthy');
  }
}

async function runCliRuntimeFlows(): Promise<void> {
  await withFixtureRepository(runConsoleErrorFlowVector);
  await withFixtureRepository(runConsoleErrorDeltaVector);
  await withFixtureRepository(runSecretLeakFlowVector);
}

async function runConsoleErrorFlowVector(project: string): Promise<void> {
  const sessionId = 'sess_console_error';
  const consoleErrorEnv = {
    PROBEFN_VITE_CONSOLE_ERROR_PORT: '4277',
  };

  try {
    await runProbe(project, [
      'session',
      'start',
      '--config',
      'test/fixtures/vite-console-error/devroll.probe.config.ts',
      '--mode',
      'mixed',
      '--browser',
      'chromium',
      '--json',
    ], consoleErrorEnv);

    const flowed = await runProbe(project, [
      'run',
      'flow',
      '--session',
      sessionId,
      '--file',
      'test/fixtures/vite-console-error/flows/trigger-error.yaml',
      '--json',
    ], consoleErrorEnv);
    const payload = parseJsonDocument(flowed.stdout, flowed.stderr) as {
      ok: boolean;
      data?: {
        steps?: string[];
        checkpointId?: string | null;
        consoleSink?: string | null;
        pageErrorSink?: string | null;
        networkSink?: string | null;
        devServerStdoutSink?: string | null;
        devServerStderrSink?: string | null;
      };
    };

    if (!payload.ok) {
      throw new Error(`Expected run flow to succeed: ${flowed.stdout || flowed.stderr}`);
    }

    if (payload.data?.checkpointId !== 'chk_after-submit') {
      throw new Error(`Expected chk_after-submit from run flow, received ${JSON.stringify(payload.data)}`);
    }

    if (
      payload.data?.steps?.join(',') !== 'page.open,page.act,checkpoint.create,report.export' ||
      !payload.data.consoleSink ||
      !payload.data.pageErrorSink ||
      !payload.data.networkSink ||
      !payload.data.devServerStdoutSink ||
      !payload.data.devServerStderrSink
    ) {
      throw new Error(`Expected sink paths and executed steps from run flow, received ${JSON.stringify(payload.data)}`);
    }
  } finally {
    await safeStopSession(project, sessionId, consoleErrorEnv);
  }
}

async function runConsoleErrorDeltaVector(project: string): Promise<void> {
  const sessionId = 'sess_console_error';
  const consoleErrorEnv = {
    PROBEFN_VITE_CONSOLE_ERROR_PORT: '4277',
  };

  try {
    await runProbe(project, [
      'session',
      'start',
      '--config',
      'test/fixtures/vite-console-error/devroll.probe.config.ts',
      '--mode',
      'mixed',
      '--browser',
      'chromium',
      '--json',
    ], consoleErrorEnv);

    const acted = await runProbe(project, [
      'page',
      'act',
      '--session',
      sessionId,
      '--action',
      'click',
      '--query',
      'Submit order',
      '--checkpoint-after',
      'after-submit',
      '--json',
    ], consoleErrorEnv);
    const payload = parseJsonDocument(acted.stdout, acted.stderr) as {
      ok: boolean;
      data?: {
        action?: string;
        checkpointId?: string | null;
        newConsoleErrors?: number;
        newPageErrors?: number;
        newNetworkFailures?: number;
      };
    };

    if (!payload.ok) {
      throw new Error(`Expected page act to succeed: ${acted.stdout || acted.stderr}`);
    }

    if (
      payload.data?.action !== 'click' ||
      payload.data?.checkpointId !== 'chk_after-submit' ||
      payload.data?.newConsoleErrors !== 1 ||
      payload.data?.newPageErrors !== 0 ||
      payload.data?.newNetworkFailures !== 1
    ) {
      throw new Error(`Expected action deltas 1/0/1 from console fixture, received ${JSON.stringify(payload.data)}`);
    }
  } finally {
    await safeStopSession(project, sessionId, consoleErrorEnv);
  }
}

async function runSecretLeakFlowVector(project: string): Promise<void> {
  const sessionId = 'sess_secret_leak';

  try {
    await runProbe(project, [
      'session',
      'start',
      '--config',
      'test/fixtures/vite-secret-leak/devroll.probe.config.ts',
      '--mode',
      'mixed',
      '--browser',
      'chromium',
      '--json',
    ]);

    const flowed = await runProbe(project, [
      'run',
      'flow',
      '--session',
      sessionId,
      '--file',
      'test/fixtures/vite-secret-leak/flows/leak.yaml',
      '--json',
    ]);
    const payload = parseJsonDocument(flowed.stdout, flowed.stderr) as {
      ok: boolean;
      data?: {
        reportPath?: string | null;
        redactedValues?: number;
      };
    };

    if (!payload.ok) {
      throw new Error(`Expected secret-leak flow to succeed: ${flowed.stdout || flowed.stderr}`);
    }

    if (!payload.data?.reportPath || (payload.data.redactedValues ?? 0) < 1) {
      throw new Error(`Expected redacted report export from leak flow, received ${JSON.stringify(payload.data)}`);
    }
  } finally {
    await safeStopSession(project, sessionId);
  }
}

async function safeStopSession(
  project: string,
  sessionId: string,
  envOverrides: Record<string, string> = {},
): Promise<void> {
  await runProbe(project, ['session', 'stop', '--session', sessionId, '--json'], envOverrides).catch(() => undefined);
}

async function withFixtureRepository(run: (project: string) => Promise<void>): Promise<void> {
  const project = await mkdtemp(path.join(tmpdir(), 'devroll-probe-vectors-'));
  try {
    await cp(path.join(repoRoot, 'test', 'fixtures'), path.join(project, 'test', 'fixtures'), { recursive: true });
    await symlink(path.join(repoRoot, 'src'), path.join(project, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    await run(project);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

function runVitest(args: string[]): Promise<CommandResult> {
  return runChecked([path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...args], repoRoot, {}, 600_000);
}

function runProbe(project: string, args: string[], envOverrides: Record<string, string> = {}): Promise<CommandResult> {
  return runChecked([path.resolve(repoRoot, '../cli/dist/bin.js'), 'probe', ...args], project, envOverrides, 150_000);
}

async function runChecked(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string>,
  timeout: number,
): Promise<CommandResult> {
  const result = await runCommand(process.execPath, args, cwd, envOverrides, timeout);
  if (result.exitCode !== 0) {
    throw new Error([
      `$ node ${args.join(' ')}`,
      result.stdout.trim(),
      result.stderr.trim(),
    ].filter(Boolean).join('\n'));
  }

  return result;
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  envOverrides: Record<string, string>,
  timeout: number,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      timeout,
      env: {
        ...process.env,
        ...envOverrides,
        DEVROLL_LAUNCHER_CWD: undefined,
        DEVROLL_LAUNCHER_VERSION: undefined,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({
        stdout,
        stderr,
        exitCode: exitCode ?? 1,
      });
    });
  });
}

function getFixtureFilter(args: string[]): FixtureName | undefined {
  const index = args.indexOf('--fixture');
  if (index < 0) {
    return undefined;
  }

  const value = args[index + 1];
  return value as FixtureName | undefined;
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function parseJsonDocument(stdout: string, stderr: string): unknown {
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  const lastJsonStart = combined.lastIndexOf('\n{');
  const candidate =
    lastJsonStart >= 0
      ? combined.slice(lastJsonStart + 1).trim()
      : combined.trim().startsWith('{')
        ? combined.trim()
        : null;

  if (!candidate) {
    throw new Error(`Could not locate JSON output in command result.\n${combined}`);
  }

  return JSON.parse(candidate);
}

main().catch((error) => {
  const envelope = toErrorEnvelope(error);
  process.stderr.write(`${JSON.stringify(envelope, null, 2)}\n`);
  process.exit(envelope.ok ? 0 : 1);
});
