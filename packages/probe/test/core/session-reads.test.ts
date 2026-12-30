import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { executeCli } from '../../src/cli/index.js';
import { listSessions, readSessionEvents } from '../../src/core/session-reads.js';
import { createSessionState, type SessionState } from '../../src/core/session-state.js';
import { MAX_EVENT_PAGE_BYTES } from '../../src/storage/event-page.js';

let repoRoot: string;
let roots: string[];
beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'probe-session-reads-'));
  roots = [repoRoot];
});
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function put(relative: string, contents: string | Buffer) {
  const filename = path.join(repoRoot, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, contents);
}

async function session(
  sessionId = 'test-session',
  artifactRoot = '.artifacts',
  overrides: Partial<SessionState> = {},
) {
  const runId = `run-${sessionId}`;
  const runRoot = path.posix.join(artifactRoot, 'runs', runId);
  const manifestPath = `${runRoot}/session.json`;
  const state = createSessionState({
    sessionId,
    runId,
    artifactRoot: runRoot,
    startedAt: '2026-01-01T00:00:00Z',
    status: 'running',
    mode: 'debug',
    browser: 'chromium',
    deterministic: {
      enabled: true,
      viewport: { width: 800, height: 600 },
      locale: 'en-US',
      timezone: 'UTC',
      colorScheme: 'light',
      reducedMotion: 'reduce',
      animationPolicy: 'freeze',
      networkIdleMs: 500,
    },
    artifacts: { manifestPath },
    ...overrides,
  });
  const statePath = path.posix.join(artifactRoot, 'session-state', `${sessionId}.json`);
  await put(statePath, JSON.stringify(state));
  const manifest = Object.fromEntries(Object.entries(state).filter(([key]) => key !== 'artifacts'));
  await put(manifestPath, JSON.stringify(manifest));
  return { state, statePath, manifestPath, runRoot };
}

function events(options: Partial<Parameters<typeof readSessionEvents>[0]> = {}) {
  return readSessionEvents({ repoRoot, sessionId: 'test-session', kind: 'console', ...options });
}

it('returns an empty list and a missing-session error without creating storage', async () => {
  expect(await listSessions({ repoRoot })).toEqual({
    ok: true, schemaVersion: '1.0', data: { sessions: [] }, warnings: [],
  });
  expect(await events()).toMatchObject({ ok: false, error: { code: 'E_SESSION_NOT_FOUND' } });
  expect(await readdir(repoRoot)).toEqual([]);
});

it('lists only projected metadata from a custom root, with chronological and ID ordering', async () => {
  const artifactRoot = 'custom/evidence';
  await session('test-b', artifactRoot);
  const first = await session('test-a', artifactRoot);
  const latest = await session('test-z', artifactRoot, {
    startedAt: '2026-01-01T00:00:01Z',
    endedAt: '2026-01-01T00:00:02Z',
    status: 'completed',
    resolvedUrl: 'https://test.example/',
  });
  await put(latest.statePath, JSON.stringify({
    ...latest.state,
    artifacts: { ...latest.state.artifacts, storageStatePath: `${latest.runRoot}/auth.json` },
    privateValue: 'test-private-value',
  }));
  await put(`${latest.runRoot}/auth.json`, '{"cookies":["test-cookie"]}');

  const options = { repoRoot, artifactRoot: path.join(repoRoot, artifactRoot) };
  expect(await listSessions(options)).toEqual({
    ok: true, schemaVersion: '1.0', warnings: [],
    data: { sessions: [latest.state, first.state, { ...first.state, sessionId: 'test-b', runId: 'run-test-b' }]
      .map(({ sessionId, runId, status, mode, browser, startedAt, endedAt }) => ({
        sessionId, runId, status, mode, browser, startedAt, ...(endedAt ? { endedAt } : {}),
      })) },
  });
  const anchor = `${latest.runRoot}/events/page-errors.ndjson`;
  await put(anchor, '{"message":"test-page-error"}\n');
  expect(await readSessionEvents({ ...options, sessionId: 'test-z', kind: 'page-errors' })).toMatchObject({
    ok: true, data: { events: [{ message: 'test-page-error' }], provenance: [{ relativePath: anchor, lineNumber: 1 }] },
  });
  expect(await events({ sessionId: 'test-z' })).toMatchObject({ ok: false, error: { code: 'E_SESSION_NOT_FOUND' } });
});

it('distinguishes malformed, unreadable and absent records without disclosing their content', async () => {
  const { state, manifestPath } = await session();
  await put('.artifacts/session-state/bad.json', '{"test-private-value"');
  await put('.artifacts/session-state/wrong-id.json', JSON.stringify(state));
  await put('.artifacts/session-state/wrong-schema.json', JSON.stringify({
    ...state, sessionId: 'wrong-schema', schemaVersion: '2.0',
  }));
  await mkdir(path.join(repoRoot, '.artifacts/session-state/unreadable.json'));
  await put(manifestPath, JSON.stringify({ ...state, sessionId: 'another-session' }));
  await put('.artifacts/session-state/staging.txt', 'test-private-value');

  expect(await listSessions({ repoRoot })).toMatchObject({
    ok: true, data: { sessions: [] }, warnings: [
      'Skipping malformed session state "bad.json".',
      'Skipping malformed session state "test-session.json".',
      'Skipping unreadable session state "unreadable.json".',
      'Skipping malformed session state "wrong-id.json".',
      'Skipping malformed session state "wrong-schema.json".',
    ],
  });
  for (const sessionId of ['bad', 'unreadable', 'test-session']) {
    expect(await events({ sessionId })).toMatchObject({
      ok: false, error: { code: 'E_STORAGE_WRITE_FAILED', message: expect.stringMatching(/malformed|unreadable/) },
    });
  }
  expect(await events({ sessionId: 'absent' })).toMatchObject({ ok: false, error: { code: 'E_SESSION_NOT_FOUND' } });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports permission errors as unreadable state', async () => {
  const { statePath } = await session();
  const filename = path.resolve(repoRoot, statePath);
  await chmod(filename, 0o000);
  try {
    expect(await events()).toMatchObject({
      ok: false, error: { code: 'E_STORAGE_WRITE_FAILED', message: 'Stored session state is unreadable.' },
    });
  } finally {
    await chmod(filename, 0o600);
  }
});

it('reads an absolute artifact root that starts with the linked path of the repository', async () => {
  const { runRoot } = await session();
  await put(`${runRoot}/events/console.ndjson`, '');
  const parent = await mkdtemp(path.join(tmpdir(), 'probe-session-link-'));
  roots.push(parent);
  const link = path.join(parent, 'repository');
  await symlink(repoRoot, link, 'junction');
  const quiet = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  const read = (args: string[], artifactRoot: string) => executeCli([...args, '--artifact-root', artifactRoot], {
    repoRoot: link, io: { stdout: quiet(), stderr: quiet() },
  });
  for (const args of [['session', 'list'], ['events', 'console', '--session', 'test-session']]) {
    expect(await read(args, path.join(link, '.artifacts'))).toBe(0);
    expect(await read(args, path.join(parent, '.artifacts'))).not.toBe(0);
  }
});

it('refuses escaping store roots and linked state, manifest, anchor and rollover paths', async () => {
  const outside = await mkdtemp(path.join(tmpdir(), 'probe-session-outside-'));
  roots.push(outside);
  const foreign = path.join(outside, 'foreign.ndjson');
  await writeFile(foreign, '{"message":"test-private-value"}\n');
  await symlink(outside, path.join(repoRoot, 'alias'), 'dir');
  for (const artifactRoot of [outside, 'alias']) {
    expect(await listSessions({ repoRoot, artifactRoot })).toMatchObject({
      ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' },
    });
  }

  const { manifestPath, runRoot } = await session();
  const stateAlias = '.artifacts/session-state/alias.json';
  await symlink(foreign, path.join(repoRoot, stateAlias));
  expect(await listSessions({ repoRoot })).toMatchObject({
    ok: true, warnings: ['Skipping unreadable session state "alias.json".'],
  });
  const anchor = `${runRoot}/events/console.ndjson`;
  await mkdir(path.resolve(repoRoot, path.posix.dirname(anchor)));
  await symlink(foreign, path.resolve(repoRoot, anchor));
  expect(await events()).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
  await rm(path.resolve(repoRoot, anchor));
  await put(anchor, '{}\n{}\n');
  await symlink(foreign, path.join(repoRoot, runRoot, 'events', 'console-0002.ndjson'));
  const result = await events({ limit: 1 });
  expect(result).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
  expect(JSON.stringify(result)).not.toContain(outside);
  await rm(path.resolve(repoRoot, manifestPath));
  await symlink(foreign, path.resolve(repoRoot, manifestPath));
  expect(await events()).toMatchObject({
    ok: false, error: { code: 'E_STORAGE_WRITE_FAILED', message: 'Stored session state is unreadable.' },
  });
});

it('does not use recorded auth or other runs as event sinks', async () => {
  const { runRoot, state, statePath } = await session();
  const storageStatePath = `${runRoot}/storage-state.json`;
  await put(storageStatePath, '{"cookies":["test-cookie"]}\n');
  for (const consoleSinkPath of [storageStatePath, '.artifacts/runs/test-other/events/console.ndjson']) {
    await put(statePath, JSON.stringify({
      ...state, artifacts: { ...state.artifacts, storageStatePath, consoleSinkPath },
    }));
    const result = await events();
    expect(result).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
    expect(JSON.stringify(result)).not.toContain('test-cookie');
  }
});

it('makes missing unrecorded sinks empty and treats named missing or corrupt sinks as storage errors', async () => {
  const { state, statePath, runRoot } = await session();
  expect(await events()).toEqual({
    ok: true, schemaVersion: '1.0', data: { events: [], provenance: [], nextOffset: null }, warnings: [],
  });
  expect(await readdir(path.resolve(repoRoot, runRoot))).toEqual(['session.json']);
  const networkSinkPath = `${runRoot}/events/network.ndjson`;
  await put(statePath, JSON.stringify({ ...state, artifacts: { ...state.artifacts, networkSinkPath } }));
  expect(await events({ kind: 'network' })).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
  await put(networkSinkPath, 'invalid\n');
  expect(await events({ kind: 'network' })).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
  await put(networkSinkPath, Buffer.concat([Buffer.from('"'), Buffer.from([0xff]), Buffer.from('"\n')]));
  expect(await events({ kind: 'network' })).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
});

it('pages across rollover segments with physical line numbers and absolute offsets', async () => {
  const { runRoot } = await session();
  const stem = `${runRoot}/events/console`;
  await put(`${stem}.ndjson`, '\n{"n":1}\n\n{"n":2}\n');
  await put(`${stem}-0002.ndjson`, '{"n":3}\n\n{"n":4}\n');
  await put(`${stem}-0003.ndjson`, '{"n":5}');
  expect(await events({ limit: 2, offset: 1 })).toMatchObject({
    ok: true,
    data: { events: [{ n: 2 }, { n: 3 }], nextOffset: 3, provenance: [
      { relativePath: `${stem}.ndjson`, lineNumber: 4 },
      { relativePath: `${stem}-0002.ndjson`, lineNumber: 1 },
    ] },
  });
  expect(await events({ limit: 2, offset: 3 })).toMatchObject({
    ok: true, data: { events: [{ n: 4 }, { n: 5 }], nextOffset: null },
  });
  expect(await events({ offset: 6 })).toMatchObject({
    ok: true, data: { events: [], provenance: [], nextOffset: null },
  });
  await rm(path.resolve(repoRoot, `${stem}-0002.ndjson`));
  expect(await events()).toMatchObject({ ok: false, error: { code: 'E_STORAGE_WRITE_FAILED' } });
});

it('defaults to one hundred records and rejects out-of-range pagination and IDs', async () => {
  const { runRoot } = await session();
  await put(`${runRoot}/events/console.ndjson`, '{}\n'.repeat(101));
  expect(await events()).toMatchObject({
    ok: true, data: { events: Array.from({ length: 100 }, () => ({})), nextOffset: 100 },
  });
  for (const input of [{ offset: -1 }, { offset: 1.5 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { sessionId: '../test-session' }]) {
    expect(await events(input)).toMatchObject({ ok: false, error: { code: 'E_MCP_INVALID_ARGS' } });
  }
});

it('counts UTF-8 event and provenance bytes and resumes at the first excluded record', async () => {
  const { runRoot } = await session();
  const event = { message: '😀'.repeat(90000) };
  await put(`${runRoot}/events/console.ndjson`, `${JSON.stringify(event)}\n`.repeat(4));
  const first = await events();
  expect(first).toMatchObject({
    ok: true, data: { events: [event, event], nextOffset: 2 },
  });
  if (!first.ok) throw new Error('Expected the first event page.');
  expect(Buffer.byteLength(JSON.stringify(first.data))).toBeLessThanOrEqual(MAX_EVENT_PAGE_BYTES);
  expect(await events({ offset: 2 })).toMatchObject({
    ok: true,
    data: { events: [event, event], nextOffset: null, provenance: [{ lineNumber: 3 }, { lineNumber: 4 }] },
  });
});

it('admits a page whose serialized data is exactly 1 MiB', async () => {
  const { runRoot } = await session();
  const anchor = `${runRoot}/events/console.ndjson`;
  const overhead = Buffer.byteLength(JSON.stringify({
    events: [''], provenance: [{ relativePath: anchor, lineNumber: 1 }], nextOffset: null,
  }));
  await put(anchor, `"${'x'.repeat(MAX_EVENT_PAGE_BYTES - overhead)}"\n`);
  const result = await events();
  if (!result.ok) throw new Error('Expected a page at the byte limit.');
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBe(MAX_EVENT_PAGE_BYTES);
});

it('fails an oversize record without an empty continuation page or a cursor', async () => {
  const { runRoot } = await session();
  const anchor = `${runRoot}/events/console.ndjson`;
  for (const size of [MAX_EVENT_PAGE_BYTES - 2, MAX_EVENT_PAGE_BYTES]) {
    await put(anchor, `{}\n"${'x'.repeat(size)}"\n`);
    const result = await events({ offset: 1 });
    expect(result).toMatchObject({
      ok: false, error: { code: 'E_STORAGE_CAP_EXCEEDED', details: { relativePath: anchor, lineNumber: 2 } },
    });
    expect(result).not.toHaveProperty('data');
    expect(await events({ offset: 1 })).toEqual(result);
  }
});
