import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright';
import { expect, it } from 'vitest';
import { parseBrowserFlow } from '../../src/contracts/flow-expect-schema.js';
import type { FlowAssertion, FlowExpectStep } from '../../src/contracts/flow-expect.js';
import { captureFlowEventPositions, evaluateFlowCheck, formatFailedFlowAssertion } from '../../src/mcp-server/flow-expect.js';

const ts = '2026-12-27T00:00:00.000Z';
const network = {
  ts, startedAt: ts, source: 'browser', type: 'network-request', url: 'https://test.local/api/orders',
  method: 'POST', pageUrl: 'https://test.local/cart', resourceType: 'fetch', durationMs: 10,
};

it('uses a flushed flow window across rollover and bounds event references', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-events-'));
  try {
    const repoRoot = await realpath(root);
    const signal = new AbortController().signal;
    const sinks = { network: 'network.ndjson' };
    const events = (records: object[]) => records.map(record => JSON.stringify(record)).join('\n') + '\n';
    await writeFile(path.join(repoRoot, sinks.network), events([{ ...network, status: 201 }]));
    const flowStart = await captureFlowEventPositions(repoRoot, sinks, signal);
    const step = { command: 'expect.network', urlMatches: '/orders$', method: 'POST', status: 201, min: 25 } as const;
    const result = await evaluateFlowCheck(step, 1, {
      repoRoot, signal, sinks, flowStart, page: {} as Page,
      flushEvents: () => writeFile(path.join(repoRoot, 'network-0002.ndjson'), events(
        Array.from({ length: 25 }, () => ({ ...network, status: 201 })),
      )),
    });
    expect(result).toMatchObject({ actual: 25, passed: true });
    expect(result.evidence.events).toHaveLength(20);
    expect(result.evidence.events?.[0]).toEqual({ relativePath: 'network-0002.ndjson', lineNumber: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { rows: [{ ...network, outcomeUnavailable: true }], actual: 0 },
  { rows: [{ ...network, status: 201, failureText: 'Test interruption', interrupted: true }], actual: 0 },
  { rows: [
    { ...network, status: 201 },
    { ts, source: 'browser', type: 'network-capture-partial', reason: 'chromium-child-target' },
  ], actual: 1 },
])('fails closed with missing or partial network evidence', async ({ rows, actual }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-partial-'));
  try {
    const repoRoot = await realpath(root);
    const sinks = { network: 'network.ndjson' };
    const result = await evaluateFlowCheck({ command: 'expect.network', urlContains: '/api/orders', status: '2xx' }, 0, {
      repoRoot, page: {} as Page, signal: new AbortController().signal, sinks, flowStart: {},
      flushEvents: () => writeFile(path.join(repoRoot, sinks.network), rows.map(row => JSON.stringify(row) + '\n').join('')),
    });
    expect(result).toMatchObject({ actual, passed: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('compares the full value and bounds only the redacted stored text', async () => {
  const selector = 'h1';
  const actual = 'x'.repeat(195) + ' Bearer ' + ['test', 'token'].join('-') + ' suffix';
  const step = parseBrowserFlow({ version: 1, steps: [{ command: 'expect.text', selector, contains: 'suffix' }] }).steps[0] as FlowExpectStep;
  const result = await evaluateFlowCheck(step, 0, {
    page: { locator: () => ({ first: () => ({ evaluateAll: async () => actual }) }) } as unknown as Page,
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result.passed).toBe(true);
  expect(result.actual).toBe(actual.slice(0, 195) + ' Bear');
});

it.each([
  ['expect.url', { equals: 'https://test.local/orders' }, 'https://test.local/cart', 'the address to equal "https://test.local/orders", got "https://test.local/cart"'],
  ['expect.url', { matches: '/orders$' }, 'https://test.local/cart', 'the address to match "/orders$", got "https://test.local/cart"'],
  ['expect.text', { query: 'Place order', contains: 'confirmed' }, 'Payment declined', '"Place order" to contain "confirmed", got "Payment declined"'],
  ['expect.hidden', { query: 'Place order' }, 2, '"Place order" to be hidden, got 2 visible matches'],
  ['expect.network', { urlMatches: '/orders$', min: 1 }, 0, 'at least 1 request matching "/orders$", got 0'],
] as const)('formats %s without changing the frozen comparison wording', (command, expected, actual, comparison) => {
  const assertion: FlowAssertion = { stepIndex: 6, command, expected, actual, passed: false, evidence: {} };
  expect(formatFailedFlowAssertion(assertion)).toBe(`Step 7 (${command}) failed: expected ${comparison}.`);
});
