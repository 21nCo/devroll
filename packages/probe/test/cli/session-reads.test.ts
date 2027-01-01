import path from 'node:path';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import { Writable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { executeCli } from '../../src/cli/index.js';
import { createErrorEnvelope, createSuccessEnvelope } from '../../src/contracts/envelopes.js';
import { listSessions, readSessionEvents } from '../../src/core/session-reads.js';

vi.mock('../../src/core/session-reads.js', () => ({
  listSessions: vi.fn(),
  readSessionEvents: vi.fn(),
}));

const repoRoot = path.resolve('test-probe-workspace');

beforeEach(() => {
  vi.resetAllMocks();
});

describe('persisted Probe reads', () => {
  it('lists an absolute artifact root through a repository alias and refuses an escaping path', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'probe-session-cli-'));
    const root = path.join(parent, 'project');
    const alias = path.join(parent, 'alias');
    try {
      await mkdir(path.join(root, 'artifacts', 'session-state'), { recursive: true });
      await symlink(root, alias, 'junction');
      await symlink(parent, path.join(root, 'outside'), 'junction');
      await symlink(root, path.join(root, 'again'), 'junction');
      const actual = await vi.importActual<typeof import('../../src/core/session-reads.js')>('../../src/core/session-reads.js');
      vi.mocked(listSessions).mockImplementation(actual.listSessions);
      const args = ['session', 'list', '--json', '--artifact-root'];
      const listed = await run([...args, path.join(alias, 'artifacts')], root);
      expect(listed.exitCode).toBe(0);
      expect(JSON.parse(listed.stdout)).toMatchObject({ ok: true, data: { sessions: [] } });
      // A link inside the repository is refused, through the alias as well as through the repository itself.
      for (const refused of [path.join(alias, 'outside'), path.join(root, 'again', 'artifacts'), path.join(alias, 'again', 'artifacts')]) {
        const result = await run([...args, refused], root);
        expect(result.exitCode, refused).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
      }
    } finally { await rm(parent, { recursive: true, force: true }); }
  });

  it('lists sessions with the requested root and keeps the reader envelope', async () => {
    const envelope = createSuccessEnvelope({
      sessions: [{
        sessionId: 'sess_test',
        runId: 'run_test',
        status: 'running',
        mode: 'debug',
        browser: 'chromium',
        startedAt: '2026-04-16T10:00:00Z',
      }],
    }, ['Skipped invalid.json.']);
    vi.mocked(listSessions).mockResolvedValue(envelope);

    const result = await run(['session', 'list', '--artifact-root', 'custom artifacts', '--json']);
    expect(listSessions).toHaveBeenCalledExactlyOnceWith({ repoRoot, artifactRoot: 'custom artifacts' });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(envelope);

    const human = await run(['session', 'list']);
    expect(listSessions).toHaveBeenLastCalledWith({ repoRoot });
    expect(human).toEqual({
      exitCode: 0,
      stdout: 'sess_test  running  chromium  run_test\n',
      stderr: 'Warning: Skipped invalid.json.\n',
    });
  });

  it('prints empty session and event messages', async () => {
    vi.mocked(listSessions).mockResolvedValue(createSuccessEnvelope({ sessions: [] }));
    vi.mocked(readSessionEvents).mockResolvedValue(createSuccessEnvelope({
      events: [], provenance: [], nextOffset: null,
    }));

    expect(await run(['session', 'list'])).toEqual({ exitCode: 0, stdout: 'No sessions.\n', stderr: '' });
    expect(await run(['events', 'console', '--session', 'sess_test'])).toEqual({
      exitCode: 0,
      stdout: 'No events.\n',
      stderr: '',
    });
    expect(readSessionEvents).toHaveBeenCalledExactlyOnceWith({
      repoRoot, sessionId: 'sess_test', kind: 'console',
    });
  });

  it.each(['console', 'network', 'page-errors'])('passes %s paging through the reader', async (kind) => {
    const envelope = createSuccessEnvelope({
      events: [{ message: 'test event' }],
      provenance: [{ relativePath: `custom/runs/run_test/events/${kind}.ndjson`, lineNumber: 5 }],
      nextOffset: 105,
    });
    vi.mocked(readSessionEvents).mockResolvedValue(envelope);

    const result = await run([
      'events', kind, '--session', 'sess_test', '--artifact-root', 'custom',
      '--limit', '1000', '--offset', '104', '--json',
    ]);
    expect(readSessionEvents).toHaveBeenCalledExactlyOnceWith({
      repoRoot, kind, sessionId: 'sess_test', artifactRoot: 'custom', limit: 1000, offset: 104,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(envelope);
  });

  it('prints one line per event with its source and escapes control characters', async () => {
    vi.mocked(readSessionEvents).mockResolvedValue(createSuccessEnvelope({
      events: [{ message: 'test\nevent' }, { message: 'next\u009b' }],
      provenance: [
        { relativePath: '.artifacts/runs/run_test/events/console.ndjson', lineNumber: 7 },
        { relativePath: '.artifacts/runs/run_test/events/console-0002.ndjson', lineNumber: 1 },
      ],
      nextOffset: null,
    }));

    expect(await run(['events', 'console', '--session', 'sess_test'])).toEqual({
      exitCode: 0,
      stdout: '.artifacts/runs/run_test/events/console.ndjson:7 {"message":"test\\nevent"}\n'
        + '.artifacts/runs/run_test/events/console-0002.ndjson:1 {"message":"next\\u{9b}"}\n',
      stderr: '',
    });
  });

  it.each([
    { args: ['session', 'list', '--artifact-root'] },
    { args: ['session', 'list', '--session', 'sess_test'] },
    { args: ['events', 'stdout', '--session', 'sess_test'] },
    { args: ['events', 'console'] },
    { args: ['events', 'console', '--session', 'sess_test', '--limit'] },
    { args: ['events', 'console', '--session', 'sess_test', '--limit', '0'] },
    { args: ['events', 'console', '--session', 'sess_test', '--limit', '1001'] },
    { args: ['events', 'console', '--session', 'sess_test', '--limit', '1e2'] },
    { args: ['events', 'console', '--session', 'sess_test', '--offset', '-1'] },
    { args: ['events', 'console', '--session', 'sess_test', '--offset', '9007199254740992'] },
    { args: ['events', 'console', '--session', 'sess_test', '--offset', '1', '--offset', '2'] },
    { args: ['events', 'console', '--session', 'sess_test', '--file', 'test.ndjson'] },
  ])('rejects $args before calling a reader', async ({ args }) => {
    const result = await run([...args, '--json']);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      schemaVersion: '1.0',
      error: { code: 'E_CONFIG_INVALID', retryable: false },
    });
    expect(listSessions).not.toHaveBeenCalled();
    expect(readSessionEvents).not.toHaveBeenCalled();
  });

  it.each([
    ['E_SESSION_NOT_FOUND', 3],
    ['E_STORAGE_CAP_EXCEEDED', 1],
  ])('preserves a %s envelope and its exit mapping', async (code, exitCode) => {
    const envelope = createErrorEnvelope({
      code,
      message: 'Test reader failure.',
      retryable: false,
      details: { sessionId: 'sess_test' },
    });
    vi.mocked(readSessionEvents).mockResolvedValue(envelope);

    const result = await run(['events', 'network', '--session', 'sess_test', '--json']);
    expect(result.exitCode).toBe(exitCode);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual(envelope);
  });
});

async function run(args: string[], root = repoRoot) {
  let stdout = '';
  let stderr = '';
  const exitCode = await executeCli(args, {
    repoRoot: root,
    io: {
      stdout: capture(text => { stdout += text; }),
      stderr: capture(text => { stderr += text; }),
    },
  });
  return { exitCode, stdout, stderr };
}

function capture(append: (text: string) => void): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      append(chunk.toString());
      callback();
    },
  });
}
