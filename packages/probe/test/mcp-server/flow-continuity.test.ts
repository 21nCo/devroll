import { trustConfig } from './trusted-fixture.js';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { createCheckpoint } from '../../src/core/index.js';
import { BrowserRunner } from '../../src/browser-runner/index.js';
import { ProbefnRuntime, actOnPage, runFlow, startSessionFromConfig, stopSession, createCheckpointFromSession } from '../../src/mcp-server/server.js';

const form = `<html><body><input id="name"><button id="submit" onclick="document.querySelector('#result').textContent=document.querySelector('#name').value+':'+(++window.count)">Submit</button><p id="result">Waiting</p><script>window.count=0</script></body></html>`;

async function fixture(html = form, maxArtifactBytes = 2 * 1024 * 1024) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-live-flow-'));
  const app = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html); });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  await writeFile(path.join(root, 'config.mjs'), `export default ${JSON.stringify({
    projectName: 'flow', storageCaps: { maxArtifactBytes },
    devServers: { web: { mode: 'attach', name: 'web', url } }, deterministicDefaults: { networkIdleMs: 10 },
  })}`);
  const runtime = new ProbefnRuntime(root, undefined, { env: await trustConfig(root) });
  await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'flow', runId: 'flow' });
  return {
    root, url, runtime,
    async steps(steps: object[]) { await writeFile(path.join(root, 'flow.json'), JSON.stringify({ version: 1, steps })); },
    async json(relative: string) { return JSON.parse(await readFile(path.join(root, relative), 'utf8')); },
    async close() {
      await stopSession(runtime, 'flow');
      app.closeAllConnections();
      await new Promise<void>(resolve => app.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

it('keeps transient form state, hashes the finalized trace, and preserves prior flow traces', async () => {
  const f = await fixture();
  try {
    await f.steps([
      { command: 'page.open', url: f.url },
      { command: 'page.act', action: 'fill', selector: '#name', value: 'Ada' },
      { command: 'page.act', action: 'click', selector: '#submit' },
      { command: 'checkpoint.create', name: 'after', includeTrace: true },
      { command: 'report.export', format: 'json' },
    ]);
    expect((await runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).ok).toBe(true);
    expect((await f.json('.artifacts/runs/flow/checkpoints/after/dom.json')).html).toContain('<p id="result">Ada:1</p>');
    const report = await f.json('.artifacts/runs/flow/report.json');
    expect(report.tracePath).toBeTypeOf('string');
    const trace = await readFile(path.join(f.root, report.tracePath));
    const manifest = await f.json('.artifacts/runs/flow/checkpoints/after/checkpoint.json');
    expect(manifest.artifacts).toContainEqual({ kind: 'trace', path: report.tracePath, sha256: createHash('sha256').update(trace).digest('hex') });
    const entries = execFileSync('unzip', ['-Z1', path.join(f.root, report.tracePath)], { encoding: 'utf8' });
    expect(entries).toContain('trace.trace');
    const events = execFileSync('unzip', ['-p', path.join(f.root, report.tracePath), 'trace.trace'], { encoding: 'utf8' });
    expect(events).toContain('Ada');
    expect(events).toContain('#submit');
    await f.steps([{ command: 'page.open', url: f.url }, { command: 'report.export', format: 'json' }]);
    await runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' });
    expect((await f.json('.artifacts/runs/flow/report.json')).tracePath).not.toBe(report.tracePath);
    expect(await readFile(path.join(f.root, report.tracePath))).toEqual(trace);
  } finally { await f.close(); }
});

it('refuses an unknown page action in a flow and in a single call', async () => {
  const f = await fixture();
  const message = 'Unknown action tap. Known actions: click, fill, select, hover, press.';
  try {
    await f.steps([{ command: 'page.open', url: f.url }, { command: 'page.act', action: 'tap', selector: '#submit' }]);
    await expect(runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).rejects.toMatchObject({ code: 'E_CONFIG_INVALID', message: expect.stringContaining(message) });
    await expect(f.json('.artifacts/runs/flow/events/network.ndjson')).rejects.toMatchObject({ code: 'ENOENT' });
    for (const target of [{ selector: '#submit' }, { query: 'Submit' }, { selector: '#absent' }]) {
      await expect(actOnPage(f.runtime, { sessionId: 'flow', action: 'tap' as 'click', ...target })).rejects.toMatchObject({ code: 'E_CONFIG_INVALID', message });
    }
  } finally { await f.close(); }
});

it('captures a real standalone trace and rejects a missing low-level trace', async () => {
  const f = await fixture();
  try {
    const { scope } = await f.runtime.resolveSessionContext('flow');
    await expect(createCheckpoint({ repoRoot: f.root, artifactStore: scope.artifactStore, sessionId: 'flow', runId: 'flow',
      browser: 'chromium', name: 'missing', includeTrace: true, tracePath: null,
      delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
      source: { url: () => f.url, viewportSize: () => ({ width: 100, height: 100 }), screenshot: async () => Buffer.from(''),
        domSnapshot: async () => '', accessibilitySnapshot: async () => '', layoutSnapshot: async () => ({}) },
    })).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    await expect(readFile(path.join(f.root, '.artifacts/runs/flow/checkpoints/missing/checkpoint.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await createCheckpointFromSession(f.runtime, { sessionId: 'flow', name: 'standalone', includeTrace: true })).ok).toBe(true);
    const manifest = await f.json('.artifacts/runs/flow/checkpoints/standalone/checkpoint.json');
    const trace = manifest.artifacts.find((artifact: { kind: string }) => artifact.kind === 'trace');
    expect((await readFile(path.join(f.root, trace.path))).subarray(0, 2).toString()).toBe('PK');
  } finally { await f.close(); }
});

it.each(['request', 'session-stop'] as const)('cancels a blocked live flow via %s, closes its browser, and rejects overlap', async (method) => {
  const f = await fixture();
  const start = BrowserRunner.prototype.startSession;
  let started!: (value: Awaited<ReturnType<typeof start>>) => void;
  const ready = new Promise<Awaited<ReturnType<typeof start>>>(resolve => { started = resolve; });
  const spy = vi.spyOn(BrowserRunner.prototype, 'startSession').mockImplementation(async function (this: BrowserRunner, options) {
    const value = await start.call(this, options); started(value); return value;
  });
  const controller = new AbortController();
  let pending: ReturnType<ProbefnRuntime['callTool']> | undefined;
  try {
    await f.steps([{ command: 'page.act', action: 'click', selector: '#never-present' }]);
    pending = f.runtime.callTool('probefn_run_flow', { sessionId: 'flow', file: 'flow.json' }, controller.signal);
    const browser = (await ready).page.context().browser()!;
    await expect(runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    if (method === 'request') controller.abort(new Error('Owned test cancellation'));
    else await stopSession(f.runtime, 'flow');
    expect((await pending).isError).toBe(true);
    expect(browser.isConnected()).toBe(false);
    await f.steps([{ command: 'page.open', url: f.url }]);
    expect((await runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).ok).toBe(true);
  } finally { controller.abort(); await pending; spy.mockRestore(); await f.close(); }
});

it('fails trace admission at the persisted run cap without returning a successful report', async () => {
  const f = await fixture(`<html><body>${randomBytes(180000).toString('base64')}</body></html>`, 65536);
  const start = BrowserRunner.prototype.startSession;
  let browser: ReturnType<Awaited<ReturnType<typeof start>>['page']['context']> | undefined;
  const spy = vi.spyOn(BrowserRunner.prototype, 'startSession').mockImplementation(async function (this: BrowserRunner, options) {
    const value = await start.call(this, options); browser = value.page.context(); return value;
  });
  try {
    await f.steps([{ command: 'report.export', format: 'json' }]);
    await expect(runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
    expect(browser?.browser()?.isConnected()).toBe(false);
    expect((await f.runtime.resolveSessionContext('flow')).session.artifacts.tracePath).toBeFalsy();
    await expect(readFile(path.join(f.root, '.artifacts/runs/flow/report.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { spy.mockRestore(); await f.close(); }
});

it('does not start a flow over an already owned standalone playback', async () => {
  const f = await fixture();
  let release!: () => void;
  let acquired!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const { session } = await f.runtime.resolveSessionContext('flow');
  const playback = f.runtime.withPlaybackSession(session, async () => { acquired(); await hold; });
  try {
    await ready;
    await f.steps([{ command: 'page.open', url: f.url }]);
    await expect(runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });
    release();
    await playback;
    expect((await runFlow(f.runtime, { sessionId: 'flow', file: 'flow.json' })).ok).toBe(true);
  } finally { release(); await playback; await f.close(); }
});

it('cancels an assertion retry without publishing a failure checkpoint', async () => {
  const f = await fixture();
  const start = BrowserRunner.prototype.startSession;
  const controller = new AbortController();
  let sampling!: () => void;
  const retrying = new Promise<void>(resolve => { sampling = resolve; });
  let attempts = 0;
  const spy = vi.spyOn(BrowserRunner.prototype, 'startSession').mockImplementation(async function (this: BrowserRunner, options) {
    const session = await start.call(this, options);
    const locator = session.page.locator.bind(session.page);
    vi.spyOn(session.page, 'locator').mockImplementation((selector, options) => {
      if (selector === '#never-present' && ++attempts === 2) sampling();
      return locator(selector, options);
    });
    return session;
  });
  let pending: ReturnType<ProbefnRuntime['callTool']> | undefined;
  try {
    await f.steps([{ command: 'expect.visible', selector: '#never-present', timeoutMs: 60_000 }]);
    pending = f.runtime.callTool('probefn_run_flow', { sessionId: 'flow', file: 'flow.json' }, controller.signal);
    expect(await Promise.race([retrying.then(() => 'retrying'), pending.then(() => 'finished')])).toBe('retrying');
    controller.abort(new Error('Test cancellation'));
    expect(await pending).toMatchObject({ isError: true, structuredContent: { ok: false } });
    await expect(f.json('.artifacts/runs/flow/checkpoints/failure-step-1/checkpoint.json')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(f.json('.artifacts/runs/flow/events/assertions.ndjson')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    controller.abort();
    await pending;
    spy.mockRestore();
    await f.close();
  }
});

it('returns the assertion failure envelope through the existing MCP flow tool', async () => {
  const f = await fixture();
  try {
    await f.steps([{ command: 'expect.text', selector: '#absent', equals: 'Ready', timeoutMs: 250 }]);
    const result = await f.runtime.callTool('probefn_run_flow', { sessionId: 'flow', file: 'flow.json' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      warnings: [],
      error: {
        code: 'E_ASSERTION_FAILED',
        message: 'Step 1 (expect.text) failed: expected #absent to equal "Ready", got no matching element.',
        retryable: false,
        details: {
          checkpointId: 'chk_failure-step-1', reportPath: null,
          assertions: [{ stepIndex: 0, actual: null, passed: false }],
        },
      },
    });
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
  } finally {
    await f.close();
  }
});

it('checks raw text and masks form copies in MCP replies, assertion events, and reports', async () => {
  const password = ['test', 'live', 'password'].join('-');
  const defaultPassword = ['test', 'initial', 'password'].join('-');
  const textarea = ['test', 'private', 'notes'].join('-');
  const shadowValue = ['test', 'shadow', 'secret'].join('-');
  const frameValue = ['test', 'frame', 'secret'].join('-');
  // A sandboxed frame has an origin of its own, and a closed shadow root hides a frame from the page's own script.
  const sandboxValue = ['test', 'sandbox', 'secret'].join('-');
  const closedValue = ['test', 'closed', 'secret'].join('-');
  const prefix = 'x'.repeat(190);
  // Without 'unsafe-eval', as many sites do: the page must still be readable.
  const f = await fixture(`<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'"></head><body>
    <input id="password" type="password" value="${defaultPassword}">
    <main><textarea name="private-secret">${textarea}</textarea></main>
    <p id="copies" data-copy="${password}">${password} ${defaultPassword} ${shadowValue} ${frameValue} ${sandboxValue} ${closedValue}</p>
    <button aria-label="Continue order">${password}</button>
    <p id="long">${prefix}${password}</p><div id="shadow"></div>
    <iframe srcdoc='<input type="password" value="${frameValue}">'></iframe>
    <iframe sandbox srcdoc='<input type="password" value="${sandboxValue}">'></iframe><div id="closed"></div>
    <script>
      document.querySelector('#closed').attachShadow({ mode: 'closed' }).innerHTML =
        '<iframe sandbox srcdoc="<input type=password value=${closedValue}>"></iframe>';
      document.querySelector('#password').value = ${JSON.stringify(password)};
      document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML =
        '<input type="password" value="${shadowValue}">';
      history.replaceState(null, '', '#${password}');
    </script>
  </body></html>`);
  try {
    await f.steps([
      { command: 'expect.text', selector: '#copies', contains: password },
      { command: 'expect.text', selector: 'main', equals: textarea },
      { command: 'expect.text', query: 'button continue order', equals: password },
      { command: 'expect.url', contains: password },
      { command: 'expect.count', selector: `[data-copy="${password}"]`, equals: 1 },
      { command: 'expect.text', selector: '#long', equals: 'Test missing text', timeoutMs: 250 },
      { command: 'report.export', format: 'json' },
    ]);
    const result = await f.runtime.callTool('probefn_run_flow', { sessionId: 'flow', file: 'flow.json' });
    expect(result.structuredContent).toMatchObject({ ok: false, error: {
      code: 'E_ASSERTION_FAILED',
      message: expect.stringContaining(`${prefix}[REDACTED]`),
      details: { assertions: [
        { passed: true, actual: Array(6).fill('[REDACTED]').join(' '), expected: { contains: '[REDACTED]' } },
        { passed: true, actual: '[REDACTED]', expected: { equals: '[REDACTED]' } },
        { passed: true, actual: '[REDACTED]', expected: { equals: '[REDACTED]' } },
        { passed: true, actual: expect.stringContaining('#[REDACTED]'), expected: { contains: '[REDACTED]' } },
        { passed: true, actual: 1, expected: { selector: '[data-copy="[REDACTED]"]' } },
        { passed: false, actual: `${prefix}[REDACTED]` },
      ] },
    } });
    const output = [
      result.content[0]!.text,
      await readFile(path.join(f.root, '.artifacts/runs/flow/events/assertions.ndjson'), 'utf8'),
      JSON.stringify((await f.json('.artifacts/runs/flow/report.json')).assertions),
    ];
    for (const evidence of output) {
      expect(evidence).toContain('[REDACTED]');
      for (const value of [password, defaultPassword, textarea, shadowValue, frameValue, sandboxValue, closedValue]) expect(evidence).not.toContain(value);
      expect(evidence).not.toContain(`${prefix}${password.slice(0, 10)}`);
    }
  } finally {
    await f.close();
  }
});
