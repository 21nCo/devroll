import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadCheckpointAuditBundle } from '../../src/analyzers/index.js';
import { buildReportJson } from '../../src/session-reporter/report-json.js';
import { assertRepositoryRelativePath, writeAtomicFile } from '../../src/storage/manifest-writer.js';
import { readEventSinkPage } from '../../src/storage/index.js';
import { RunFiles } from '../../src/storage/run-files.js';
import { readBaselineRegistry } from '../../src/visual-baselines/baseline-registry.js';
import { compareBaseline, recordBaseline } from '../../src/visual-baselines/index.js';

const artifactRoot = '.artifacts/runs/run';
const folder = `${artifactRoot}/checkpoints/home`;
const viewport = { width: 10, height: 10 };
const marker = 'test-outside-text';
let parent: string;
let repoRoot: string;
let outside: string;

beforeEach(async () => {
  parent = await mkdtemp(path.join(os.tmpdir(), 'probe-run-files-'));
  repoRoot = path.join(parent, 'workspace');
  outside = path.join(parent, 'outside.json');
  await mkdir(path.join(repoRoot, folder), { recursive: true });
  await writeFile(outside, JSON.stringify({ elements: [], note: marker }));
  await put(`${artifactRoot}/session.json`, { sessionId: 'session', runId: 'run' });
  for (const kind of ['layout', 'dom', 'ax', 'screenshot']) await put(`${folder}/${kind}.json`, { elements: [] });
  await checkpoint({});
});
afterEach(async () => { await rm(parent, { recursive: true, force: true }); });

async function put(relative: string, value: unknown) {
  await mkdir(path.dirname(path.join(repoRoot, relative)), { recursive: true });
  await writeFile(path.join(repoRoot, relative), JSON.stringify(value));
}
async function checkpoint(paths: Record<string, string>) {
  await put(`${folder}/checkpoint.json`, {
    sessionId: 'session', runId: 'run', checkpointId: 'home', name: 'home', url: 'about:blank', viewport, browser: 'chromium',
    createdAt: '2026-01-01T00:00:00.000Z',
    artifacts: ['layout', 'dom', 'ax', 'screenshot'].map(kind => ({ kind, path: paths[kind] ?? `${folder}/${kind}.json` })),
  });
}
const input = () => ({ repoRoot, artifactRoot, checkpointId: 'home' });
const baselineKey = 'home.desktop.chromium.light.10x10.utc';
const deterministic = {
  enabled: true, viewport, locale: 'en-US', timezone: 'UTC', colorScheme: 'light', reducedMotion: 'reduce', animationPolicy: 'freeze', networkIdleMs: 10,
} as const;
const record = () => recordBaseline({ ...input(), sessionId: 'session', runId: 'run', baselineKey, deterministic });
const report = (root: string) => buildReportJson({ repoRoot: root, session: {
  sessionId: 'session', runId: 'run', mode: 'debug', browser: 'chromium', artifactRoot, startedAt: '2026-01-01T00:00:00.000Z',
  status: 'completed', deterministic: {}, artifacts: { manifestPath: `${artifactRoot}/session.json` },
} });
const refused = { code: 'E_STORAGE_WRITE_FAILED', message: 'Stored path is linked, changed, or has an unexpected file type.' };

describe('files named by a stored record', () => {
  it('reads a layout inside its run', async () => {
    expect(await loadCheckpointAuditBundle(input())).toMatchObject({
      checkpointPath: `${folder}/checkpoint.json`, layoutPath: `${folder}/layout.json`, layout: { elements: [] },
    });
  });

  it.each([
    ['an absolute path', async () => outside],
    ['a parent path', async () => '../outside.json'],
    ['another file of the workspace', async () => { await put('private.json', { note: marker }); return 'private.json'; }],
    ['a symbolic link', async () => { await symlink(outside, path.join(repoRoot, folder, 'linked.json')); return `${folder}/linked.json`; }],
    ['a hard link', async () => { await link(outside, path.join(repoRoot, folder, 'linked.json')); return `${folder}/linked.json`; }],
  ])('refuses a layout recorded as %s', async (_name, prepare) => {
    await checkpoint({ layout: await prepare() });
    await expect(loadCheckpointAuditBundle(input())).rejects.toMatchObject(refused);
  });

  it('copies no outside file into a baseline and compares with none', async () => {
    await checkpoint({ dom: outside });
    await expect(record()).rejects.toMatchObject(refused);
    await expect(readdir(path.join(repoRoot, '.artifacts/baselines'))).rejects.toMatchObject({ code: 'ENOENT' });

    await checkpoint({});
    await put('.artifacts/baselines/registry.json', { entries: [{ baselineKey, dimensions: viewport, artifacts: { screenshotPath: outside, layoutPath: outside } }] });
    await expect(compareBaseline({ ...input(), runId: 'run', baselineKey })).rejects.toMatchObject(refused);
  });

  it('writes a baseline inside its folder when a stored file is a link', async () => {
    const entry = `.artifacts/baselines/entries/${baselineKey}`;
    const before = await readFile(outside, 'utf8');
    await mkdir(path.join(repoRoot, entry), { recursive: true });
    await symlink(outside, path.join(repoRoot, entry, 'dom.json'));
    await symlink(outside, path.join(repoRoot, '.artifacts/baselines/registry.json.tmp'));
    await record();
    expect(await readFile(outside, 'utf8')).toBe(before);
    expect((await lstat(path.join(repoRoot, entry, 'dom.json'))).isFile()).toBe(true);
    expect(await readdir(path.join(repoRoot, entry))).toEqual(['ax.json', 'checkpoint.json', 'dom.json', 'layout.json', 'screenshot.png']);
    expect(JSON.parse(await readFile(path.join(repoRoot, '.artifacts/baselines/registry.json'), 'utf8'))).toMatchObject({ entries: [{ baselineKey }] });
  });

  it.each(['entries', `entries/${baselineKey}`])('refuses a baseline whose %s folder is a link', async folderName => {
    const target = path.join(parent, 'outside-folder');
    const linked = path.join(repoRoot, '.artifacts/baselines', folderName);
    await mkdir(target);
    await mkdir(path.dirname(linked), { recursive: true });
    await symlink(target, linked, 'junction');
    await expect(record()).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
    expect(await readdir(target)).toEqual([]);
  });

  it('refuses a baseline folder that is a link', async () => {
    const target = path.join(parent, 'outside-folder');
    await mkdir(target);
    await symlink(target, path.join(repoRoot, '.artifacts/baselines'), 'junction');
    await expect(record()).rejects.toMatchObject(refused);
    await expect(RunFiles.create(repoRoot, '.artifacts/baselines/new')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
    expect(await readdir(target)).toEqual([]);
  });

  it('refuses a report whose run folder is a link', async () => {
    await rename(path.join(repoRoot, artifactRoot), path.join(parent, 'outside-run'));
    await symlink(path.join(parent, 'outside-run'), path.join(repoRoot, artifactRoot), 'junction');
    await expect(report(repoRoot)).rejects.toMatchObject(refused);
  });

  it('reads and writes a repository that is reached through a link', async () => {
    const alias = path.join(parent, 'alias');
    await symlink(repoRoot, alias, 'junction');
    await expect(lstat(path.join(repoRoot, '.artifacts/baselines'))).rejects.toMatchObject({ code: 'ENOENT' });
    await recordBaseline({ ...input(), repoRoot: alias, sessionId: 'session', runId: 'run', baselineKey, deterministic });
    expect(await readdir(path.join(repoRoot, '.artifacts/baselines'))).toEqual(['entries', 'registry.json']);
    expect(JSON.stringify(await report(alias))).toContain(`${folder}/checkpoint.json`);
  });

  it('finds a repository whose path goes back out of a linked folder', async () => {
    const elsewhere = path.join(parent, 'elsewhere', 'deep');
    await mkdir(elsewhere, { recursive: true });
    await symlink(elsewhere, path.join(parent, 'linked'), 'junction');
    const alias = [parent, 'linked', '..', 'workspace'].join(path.sep);
    await recordBaseline({ ...input(), repoRoot: alias, sessionId: 'session', runId: 'run', baselineKey, deterministic });
    expect(await readdir(path.join(repoRoot, '.artifacts/baselines'))).toEqual(['entries', 'registry.json']);
    expect(JSON.stringify(await report(alias))).toContain(`${folder}/checkpoint.json`);
  });

  it('records into and compares with a baseline folder whose name starts with a tilde', async () => {
    const baselineRoot = './~baselines';
    await recordBaseline({ ...input(), sessionId: 'session', runId: 'run', baselineKey, deterministic, baselineRoot });
    expect(await readdir(path.join(repoRoot, '~baselines'))).toEqual(['entries', 'registry.json']);
    expect((await readBaselineRegistry(repoRoot, baselineRoot)).entries).toMatchObject([{ baselineKey }]);
    await expect(RunFiles.create(repoRoot, '~baselines')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
  });

  it('refuses a linked baseline registry and leaves the baseline as it was', async () => {
    const before = await readFile(outside, 'utf8');
    await mkdir(path.join(repoRoot, '.artifacts/baselines'), { recursive: true });
    await symlink(outside, path.join(repoRoot, '.artifacts/baselines/registry.json'));
    await expect(record()).rejects.toMatchObject(refused);
    expect(await readFile(outside, 'utf8')).toBe(before);
    expect(await readdir(path.join(repoRoot, '.artifacts/baselines'))).toEqual(['registry.json']);
  });

  it('leaves a linked checkpoint record out of the report', async () => {
    await mkdir(path.join(repoRoot, artifactRoot, 'checkpoints/linked'));
    await writeFile(outside, JSON.stringify({ checkpointId: 'linked', name: marker, url: marker, viewport, createdAt: '2026-01-01T00:00:00.000Z', artifacts: [] }));
    await symlink(outside, path.join(repoRoot, artifactRoot, 'checkpoints/linked/checkpoint.json'));
    const written = JSON.stringify(await report(repoRoot));
    expect(written).toContain(`${folder}/checkpoint.json`);
    expect(written).not.toContain(marker);
  });

  it('refuses an event page whose rollover file is a link', async () => {
    const sink = `${artifactRoot}/events/console.ndjson`;
    await put(sink, { text: 'first' });
    await writeFile(outside, `${JSON.stringify({ text: marker })}\n`);
    await symlink(outside, path.join(repoRoot, artifactRoot, 'events/console-0002.ndjson'));
    await expect(readEventSinkPage(repoRoot, sink)).rejects.toMatchObject(refused);
  });
});

describe('atomic writes', () => {
  it('writes and replaces a file in a repository that is reached through a link', async () => {
    const alias = path.join(parent, 'alias');
    await symlink(repoRoot, alias, 'junction');
    for (const text of ['first', 'second']) await writeAtomicFile(alias, 'notes/entry.txt', text);
    expect(await readFile(path.join(repoRoot, 'notes/entry.txt'), 'utf8')).toBe('second');
    expect(await readdir(path.join(repoRoot, 'notes'))).toEqual(['entry.txt']);
  });

  it('writes a file with the longest name a folder takes', async () => {
    const name = 'n'.repeat(255);
    await writeAtomicFile(repoRoot, `notes/${name}`, 'text');
    expect(await readdir(path.join(repoRoot, 'notes'))).toEqual([name]);
  });

  it('refuses a linked folder and a linked file', async () => {
    const target = path.join(parent, 'outside-folder');
    await mkdir(target);
    await symlink(target, path.join(repoRoot, 'notes'), 'junction');
    await expect(writeAtomicFile(repoRoot, 'notes/entry.txt', 'text')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
    expect(await readdir(target)).toEqual([]);
    await link(outside, path.join(repoRoot, 'entry.txt'));
    await expect(writeAtomicFile(repoRoot, 'entry.txt', 'text')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED' });
  });
});

describe('repository-relative paths', () => {
  it.each(['D:folder', 'd:/folder', './D:folder', 'folder/../D:folder', 'D:folder/../safe', 'a:b'])('refuses %s, which can name a drive', value => {
    expect(() => assertRepositoryRelativePath(value)).toThrow('must not start with a drive name');
  });

  it.each(['run:1.txt', 'folder/D:name', 'folder/12:30.txt'])('keeps %s', value => {
    expect(assertRepositoryRelativePath(value)).toBe(value);
  });
});
