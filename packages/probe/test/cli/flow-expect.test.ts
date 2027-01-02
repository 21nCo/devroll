import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { BrowserRunner } from '../../src/browser-runner/index.js';
import { executeCli } from '../../src/cli/index.js';
import { ProbefnRuntime, startSessionFromConfig, stopSession } from '../../src/mcp-server/index.js';

const html = await readFile(new URL('../fixtures/flow-expect/cart.html', import.meta.url));
const file = 'flow.yaml';
const sessionId = 'sess_checks';
const runId = 'run_checks';
const runRoot = `.artifacts/runs/${runId}`;
const app = createServer((request, response) => {
  if (request.url === '/api/orders' && request.method === 'POST') {
    response.writeHead(201, { 'content-type': 'application/json' }).end('{}');
  } else if (request.url === '/unmaskable') {
    // Nested labels around a sensitive control make the checkpoint refuse the page.
    response.writeHead(200, { 'content-type': 'text/html' })
      .end('<h1>Payment declined</h1><label>Card <label>PIN <input type="password" value="test-password"></label></label>');
  } else if (request.url === '/crowded') {
    // More distinct names in front of short values than one checkpoint can mask.
    response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Payment declined</h1>'
      + Array.from({ length: 4_200 }, (_, index) => `<!--${index}_${'a'.repeat(1_012)}_token=test-->`).join(''));
  } else {
    response.writeHead(200, { 'content-type': 'text/html' }).end(html);
  }
});

let repoRoot: string;
let url: string;

beforeAll(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-expect-'));
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(app.address() as { port: number }).port}/cart`;
  await writeFile(path.join(repoRoot, 'config.mjs'), `export default ${JSON.stringify({
    projectName: 'checks',
    devServers: { web: { mode: 'attach', name: 'web', url } },
    deterministicDefaults: { networkIdleMs: 25 },
  })}`);
  await startSessionFromConfig(new ProbefnRuntime(repoRoot, undefined, { configuration: 'command-line' }), { configPath: 'config.mjs', sessionId, runId });
});

afterAll(async () => {
  try {
    if (repoRoot) await stopSession(new ProbefnRuntime(repoRoot), sessionId);
  } finally {
    if (app.listening) {
      app.closeAllConnections();
      await new Promise<void>(resolve => app.close(() => resolve()));
    }
    if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
  }
});

async function cli(args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await executeCli(args, { repoRoot, io: {
    stdout: new Writable({ write(chunk, _encoding, callback) { stdout += chunk.toString(); callback(); } }),
    stderr: new Writable({ write(chunk, _encoding, callback) { stderr += chunk.toString(); callback(); } }),
  } });
  return { code, stdout, stderr };
}

async function flow(steps: object[], json = true) {
  // JSON syntax is also valid YAML and lets each test assemble a precise flow.
  await writeFile(path.join(repoRoot, file), JSON.stringify({ version: 1, steps }));
  return cli(['run', 'flow', '--session', sessionId, '--file', file, ...(json ? ['--json'] : [])]);
}

const click = (selector: string) => ({ command: 'page.act', action: 'click', selector });
const openCart = { command: 'page.open', url: '/cart' };

it('reads a quiet recorded page-error sink as empty and reports its subsequent loss', async () => {
  const result = await flow([openCart, { command: 'expect.noConsoleErrors' }]);
  expect(result).toMatchObject({ code: 0, stderr: '' });
  const { pageErrorSink } = JSON.parse(result.stdout).data;
  expect(pageErrorSink).toBe(`${runRoot}/events/page-errors.ndjson`);
  expect(await readFile(path.join(repoRoot, pageErrorSink), 'utf8')).toBe('');

  const args = ['events', 'page-errors', '--session', sessionId, '--json'];
  const empty = await cli(args);
  expect(empty).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(empty.stdout).data).toEqual({ events: [], provenance: [], nextOffset: null });
  await unlink(path.join(repoRoot, pageErrorSink));
  const missing = await cli(args);
  expect(missing).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(missing.stderr).error.code).toBe('E_STORAGE_WRITE_FAILED');
});

it.each([
  { command: 'expect.url', fields: { matches: '/cart$' }, before: [], actual: () => url },
  { command: 'expect.visible', fields: { query: 'Place order' }, before: [], actual: () => 1 },
  { command: 'expect.hidden', fields: { selector: '.closed' }, before: [], actual: () => 0 },
  { command: 'expect.text', fields: { selector: 'h1', equals: ' Payment  declined ' }, before: [], actual: () => 'Payment declined' },
  { command: 'expect.count', fields: { selector: 'li.item', equals: 2 }, before: [], actual: () => 2 },
  { command: 'expect.count', fields: { selector: 'li.missing', equals: 0 }, before: [], actual: () => null },
  { command: 'expect.visible', fields: { query: 'button dispatch order' }, before: [], actual: () => 2 },
  { command: 'expect.visible', fields: { query: 'textbox receipt reference' }, before: [], actual: () => 1 },
  { command: 'expect.text', fields: { query: 'button dispatch order', equals: 'Unavailable' }, before: [], actual: () => 'Unavailable' },
  { command: 'expect.count', fields: { selector: 'button:disabled, input[readonly]', equals: 3 }, before: [], actual: () => 3 },
  { command: 'expect.network', fields: { urlContains: '/api/orders', method: 'POST', status: '2xx' }, before: [click('#order'), click('#quiet')], actual: () => 1 },
  { command: 'expect.noConsoleErrors', fields: { since: 'step' }, before: [click('#errors'), click('#quiet')], actual: () => 0 },
])('passes $command against recorded browser evidence', async ({ command, fields, before, actual }) => {
  const result = await flow([openCart, ...before, { command, ...fields }]);
  expect(result).toMatchObject({ code: 0, stderr: '' });
  const { data } = JSON.parse(result.stdout);
  expect(data.assertions).toMatchObject([{ stepIndex: before.length + 1, command, passed: true, actual: actual() }]);
  if (command === 'expect.network') {
    expect(data.assertions[0].evidence.events).toEqual([{ relativePath: `${runRoot}/events/network.ndjson`, lineNumber: expect.any(Number) }]);
  }
});

it.each([
  { command: 'expect.url', fields: { contains: '/orders/', timeoutMs: 250 }, before: [],
    message: () => `the address to contain "/orders/", got "${url}"` },
  { command: 'expect.visible', fields: { selector: '.closed', timeoutMs: 250 }, before: [],
    message: () => '.closed to be visible, got no visible match' },
  { command: 'expect.hidden', fields: { selector: '.error', timeoutMs: 250 }, before: [],
    message: () => '.error to be hidden, got 1 visible match' },
  { command: 'expect.hidden', fields: { query: 'button dispatch order', timeoutMs: 250 }, before: [],
    message: () => '"button dispatch order" to be hidden, got 2 visible matches' },
  { command: 'expect.text', fields: { selector: 'h1', equals: 'Order confirmed', timeoutMs: 250 }, before: [],
    message: () => 'h1 to equal "Order confirmed", got "Payment declined"' },
  { command: 'expect.text', fields: { selector: '#absent', equals: 'Order confirmed', timeoutMs: 250 }, before: [],
    message: () => '#absent to equal "Order confirmed", got no matching element' },
  { command: 'expect.count', fields: { selector: 'li.item', equals: 3, timeoutMs: 250 }, before: [],
    message: () => '3 matches for li.item, got 2' },
  { command: 'expect.network', fields: { urlContains: '/api/orders', method: 'POST', status: '2xx' }, before: [],
    message: () => 'at least 1 POST request containing "/api/orders" with status 2xx, got 0' },
  { command: 'expect.noConsoleErrors', fields: {}, before: [click('#errors')],
    message: () => 'no console or page errors, got 2' },
])('fails $command with the frozen message', async ({ command, fields, before, message }) => {
  const result = await flow([openCart, ...before, { command, ...fields }]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  const failure = JSON.parse(result.stderr);
  expect(failure).toMatchObject({
    ok: false,
    schemaVersion: '1.0',
    error: {
      code: 'E_ASSERTION_FAILED',
      message: `Step ${before.length + 2} (${command}) failed: expected ${message()}.`,
      retryable: false,
      details: {
        checkpointId: expect.stringMatching(new RegExp(`^chk_failure-step-${before.length + 2}(?:-\\d+)?$`)),
        reportPath: null,
        assertions: [{ stepIndex: before.length + 1, command, passed: false }],
      },
    },
    warnings: [],
  });
  if ('selector' in fields && fields.selector === '#absent') expect(failure.error.details.assertions[0].actual).toBeNull();
});

it.each([
  { command: 'page.unknown' },
  { command: 'page.act', action: 'click', selector: 42 },
  { command: 'expect.count', selector: ' ', equals: 1 },
  { command: 'expect.url', matches: '[' },
  { command: 'expect.network', urlMatches: '[' },
  { command: 'expect.text', selector: 'h1' },
  { command: 'expect.hidden', selector: '.closed', extra: true },
  { command: 'expect.visible', selector: 'h1', query: 'Place order' },
])('rejects the entire invalid flow before starting a browser (%j)', async step => {
  const start = vi.spyOn(BrowserRunner.prototype, 'startSession');
  try {
    const result = await flow([openCart, step]);
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: { code: 'E_CONFIG_INVALID' } });
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
  }
});

it('keeps disabled semantic candidates out of action resolution', async () => {
  const result = await flow([openCart, { command: 'page.act', action: 'click', query: 'button dispatch order' }]);
  expect(result).toMatchObject({ code: 3, stdout: '' });
  expect(JSON.parse(result.stderr).error.code).toBe('E_ACTION_TARGET_NOT_FOUND');
});

it('reports a browser-rejected selector as a bounded, redacted check failure', async () => {
  const credential = ['ghp', 'TestSelectorCredential'].join('_');
  const selector = `input{ Bearer ${credential} ${'x'.repeat(220)} test-tail`;
  const result = await flow([openCart, { command: 'expect.count', selector, equals: 1 }, click('#errors')]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  const { error } = JSON.parse(result.stderr);
  expect(error).toMatchObject({
    code: 'E_ASSERTION_FAILED',
    message: expect.stringMatching(/^Step 2 \(expect\.count\) failed: could not evaluate selector input\{/),
    details: { checkpointId: expect.stringMatching(/^chk_failure-step-2(?:-\d+)?$/), assertions: [{ passed: false }] },
  });
  const stored = error.details.assertions[0].expected.selector;
  expect(stored).toHaveLength(200);
  expect(error.message).toBe(`Step 2 (expect.count) failed: could not evaluate selector ${stored}.`);
  expect(result.stderr).toContain('Bearer [REDACTED]');
  expect(result.stderr).not.toContain(credential);
  expect(result.stderr).not.toContain('test-tail');
});

it('reports a browser-rejected action selector with its flow step number', async () => {
  const result = await flow([openCart, click('input{')]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(result.stderr).error).toMatchObject({
    code: 'E_ASSERTION_FAILED',
    message: 'Step 2 (page.act) failed: could not perform the action with its selector.',
  });
});

it('retries a check until the fixture updates', async () => {
  const result = await flow([click('#show'), { command: 'expect.text', selector: 'h1', equals: 'Order confirmed' }]);
  expect(result).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(result.stdout).data.assertions[0]).toMatchObject({ actual: 'Order confirmed', passed: true });
});

it('preserves a same-named checkpoint, saves the failed check, and exports both formats', async () => {
  // This name is exactly the one the fourth step would otherwise use.
  const steps = [
    openCart,
    { command: 'checkpoint.create', name: 'failure-step-4' },
    { command: 'expect.count', selector: 'li.item', equals: 2 },
    { command: 'expect.text', selector: 'h1', equals: 'Order confirmed', timeoutMs: 250 },
    { command: 'checkpoint.create', name: 'skipped', includeTrace: true },
    { command: 'report.export', format: 'markdown' },
  ];
  const result = await flow(steps, false);
  const checkpoint = 'chk_failure-step-4-2';
  expect(result).toEqual({
    code: 1, stdout: '',
    stderr: 'E_ASSERTION_FAILED: Step 4 (expect.text) failed: expected h1 to equal "Order confirmed", got "Payment declined".\n'
      + `Checkpoint: ${checkpoint}\nReport: ${runRoot}/report.md\n`,
  });
  const stored = await readFile(path.join(repoRoot, runRoot, 'checkpoints/failure-step-4-2/checkpoint.json'), 'utf8');
  expect(JSON.parse(stored)).toMatchObject({ checkpointId: checkpoint });
  const markdown = await readFile(path.join(repoRoot, runRoot, 'report.md'), 'utf8');
  expect(markdown).toContain('## Assertions');
  expect(markdown).toContain('Expected: {"selector":"h1","equals":"Order confirmed"}');
  expect(markdown).toContain('Actual: "Payment declined"');
  await expect(readFile(path.join(repoRoot, runRoot, 'checkpoints/skipped/checkpoint.json'))).rejects.toMatchObject({ code: 'ENOENT' });

  const exportRun = await cli(['report', 'export', '--session', sessionId, '--format', 'json', '--json']);
  expect(exportRun).toMatchObject({ code: 0, stderr: '' });
  const report = JSON.parse(await readFile(path.join(repoRoot, runRoot, 'report.json'), 'utf8'));
  expect(report.assertions.slice(-2)).toMatchObject([
    { stepIndex: 2, passed: true, actual: 2 },
    {
      stepIndex: 3, passed: false, expected: { selector: 'h1', equals: 'Order confirmed' }, actual: 'Payment declined',
      evidence: { checkpointId: checkpoint },
    },
  ]);
  expect(JSON.parse(exportRun.stdout).data.assertions).toEqual(report.assertions);
});

it('still reports the failed check when its page cannot be saved safely', async () => {
  const result = await flow([
    openCart, { command: 'checkpoint.create', name: 'before-unmaskable' },
    { command: 'page.open', url: '/unmaskable' },
    { command: 'expect.text', selector: 'h1', equals: 'Order confirmed', timeoutMs: 250 },
  ]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  const { error } = JSON.parse(result.stderr);
  expect(error).toMatchObject({
    code: 'E_ASSERTION_FAILED',
    message: 'Step 4 (expect.text) failed: expected h1 to equal "Order confirmed", got "Payment declined".'
      + ' No checkpoint was saved: Required checkpoint artifacts could not be captured.',
    details: { checkpointId: null, assertions: [{ stepIndex: 3, passed: false }] },
  });
  expect(error.details.assertions[0].evidence).not.toHaveProperty('checkpointId');
  expect(result.stderr).not.toContain('test-password');
  const persisted = await readFile(path.join(repoRoot, runRoot, 'events/assertions.ndjson'), 'utf8');
  expect(JSON.parse(persisted.trimEnd().split('\n').at(-1)!)).toMatchObject({ stepIndex: 3, passed: false });
});

it('says why a page with too many short secret values has no checkpoint', async () => {
  const reason = 'The page holds more short secret values than Probe can mask in one checkpoint, so nothing was written.'
    + ' Show less of this data on the page, then create the checkpoint again.';
  const checked = await flow([
    { command: 'page.open', url: '/crowded' },
    { command: 'expect.text', selector: 'h1', equals: 'Order confirmed', timeoutMs: 250 },
  ]);
  expect(checked).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(checked.stderr).error).toMatchObject({
    code: 'E_ASSERTION_FAILED', retryable: false, details: { checkpointId: null },
    message: `Step 2 (expect.text) failed: expected h1 to equal "Order confirmed", got "Payment declined". No checkpoint was saved: ${reason}`,
  });
  const requested = await flow([{ command: 'page.open', url: '/crowded' }, { command: 'checkpoint.create', name: 'crowded' }]);
  expect(requested.stdout).toBe('');
  expect(requested.code).not.toBe(0);
  expect(JSON.parse(requested.stderr).error).toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED', retryable: false, message: reason });
  await expect(readFile(path.join(repoRoot, runRoot, 'checkpoints/crowded/checkpoint.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('redacts the actual page text in the failure and persisted assertion', async () => {
  const result = await flow([openCart, { command: 'expect.text', selector: '#secret', equals: 'safe', timeoutMs: 250 }]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  expect(result.stderr).not.toContain('test-token');
  expect(result.stderr).toContain('Bearer [REDACTED]');
  const persisted = await readFile(path.join(repoRoot, runRoot, 'events/assertions.ndjson'), 'utf8');
  expect(persisted).not.toContain('test-token');
  const assertion = JSON.parse(persisted.trimEnd().split('\n').at(-1)!);
  expect(assertion).toMatchObject({ actual: 'Bearer [REDACTED]', passed: false });
});
