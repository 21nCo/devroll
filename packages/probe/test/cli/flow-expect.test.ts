import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  await startSessionFromConfig(new ProbefnRuntime(repoRoot), { configPath: 'config.mjs', sessionId, runId });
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

it.each([
  { command: 'expect.url', fields: { matches: '/cart$' }, before: [], actual: () => url },
  { command: 'expect.visible', fields: { query: 'Place order' }, before: [], actual: () => 1 },
  { command: 'expect.hidden', fields: { selector: '.closed' }, before: [], actual: () => 0 },
  { command: 'expect.text', fields: { selector: 'h1', equals: ' Payment  declined ' }, before: [], actual: () => 'Payment declined' },
  { command: 'expect.count', fields: { selector: 'li.item', equals: 2 }, before: [], actual: () => 2 },
  { command: 'expect.count', fields: { selector: 'li.missing', equals: 0 }, before: [], actual: () => null },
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

it('redacts the actual page text in the failure and persisted assertion', async () => {
  const result = await flow([{ command: 'expect.text', selector: '#secret', equals: 'safe', timeoutMs: 250 }]);
  expect(result).toMatchObject({ code: 1, stdout: '' });
  expect(result.stderr).not.toContain('test-token');
  expect(result.stderr).toContain('Bearer [REDACTED]');
  const persisted = await readFile(path.join(repoRoot, runRoot, 'events/assertions.ndjson'), 'utf8');
  expect(persisted).not.toContain('test-token');
  const assertion = JSON.parse(persisted.trimEnd().split('\n').at(-1)!);
  expect(assertion).toMatchObject({ actual: 'Bearer [REDACTED]', passed: false });
});
