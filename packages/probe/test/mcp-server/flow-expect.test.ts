import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import type { Page } from 'playwright';
import { expect, it, vi } from 'vitest';
import { parseBrowserFlow } from '../../src/contracts/flow-expect-schema.js';
import type { FlowAssertion, FlowExpectStep } from '../../src/contracts/flow-expect.js';
import { captureFlowEventPositions, evaluateFlowCheck, formatFailedFlowAssertion } from '../../src/mcp-server/flow-expect.js';

/** The frames after the first one answer with their form values, or not at all. */
function samplePage(value: string | null = null, formValues: string[] = [], embedded: Array<string[] | undefined> = []): Page {
  const frame = (result: unknown) => ({ _connection: { toImpl: () => ({ selectors: {
    _parseSelector: () => ({ world: 'utility' }),
    callOnSelector: () => result === undefined ? new Promise(() => {}) : Promise.resolve({ result }),
  } }) } });
  const main = frame({ value, formValues });
  return {
    mainFrame: () => main,
    frames: () => embedded.length ? [frame(formValues), ...embedded.map(frame)] : [main],
  } as unknown as Page;
}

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
      repoRoot, signal, sinks, flowStart, page: samplePage(),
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

it('ends a check whose address pattern takes too long', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-pattern-')));
  try {
    const slow = '^https://test.local/(a+)+$';
    const url = `https://test.local/${'a'.repeat(60)}!`;
    const sinks = { network: 'network.ndjson' };
    const options = {
      repoRoot: root, signal: new AbortController().signal, sinks, flowStart: {}, page: Object.assign(samplePage(url), { url: () => url }),
      flushEvents: () => writeFile(path.join(root, sinks.network), [1, 2, 3].map(() => JSON.stringify({ ...network, url, status: 201 }) + '\n').join('')),
    };
    for (const step of [
      { command: 'expect.url', matches: slow, timeoutMs: 60_000 },
      { command: 'expect.network', urlMatches: slow },
    ] as const) {
      const started = performance.now();
      const result = await evaluateFlowCheck(step, 0, options);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(result).toMatchObject({ passed: false, actual: null, diagnostic: 'pattern-timeout' });
      expect(formatFailedFlowAssertion(result, result.diagnostic)).toBe(`Step 1 (${step.command}) failed: the address pattern took longer than 1000 ms. Simplify it.`);
    }
    await expect(evaluateFlowCheck({ command: 'expect.network', urlMatches: slow, method: 'GET', min: 0 }, 0, options)).resolves.toMatchObject({ actual: 0, passed: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('tests the address pattern once for the known address and once for the read one', async () => {
  const url = 'https://test.local/orders';
  const run = vi.spyOn(Script.prototype, 'runInContext');
  try {
    await expect(evaluateFlowCheck({ command: 'expect.url', matches: '/orders$' }, 0, {
      repoRoot: os.tmpdir(), signal: new AbortController().signal, sinks: {}, flowStart: {}, flushEvents: async () => {},
      page: Object.assign(samplePage(url), { url: () => url }),
    })).resolves.toMatchObject({ actual: url, passed: true });
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    run.mockRestore();
  }
});

it('does not test addresses after the flow was cancelled at the last record', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-cancelled-')));
  const flow = new AbortController();
  const cancelled = new Error('cancelled');
  const check = flow.signal.throwIfAborted.bind(flow.signal);
  let checksSinceFlush: number | undefined;
  // The first check follows the flush and the second one the only record: cancel before its address is tested.
  flow.signal.throwIfAborted = () => {
    check();
    if (checksSinceFlush !== undefined && ++checksSinceFlush === 2) flow.abort(cancelled);
  };
  const run = vi.spyOn(Script.prototype, 'runInContext');
  try {
    const sinks = { network: 'network.ndjson' };
    await expect(evaluateFlowCheck({ command: 'expect.network', urlMatches: '/orders$' }, 0, {
      repoRoot: root, signal: flow.signal, sinks, flowStart: {}, page: samplePage(),
      flushEvents: async () => {
        await writeFile(path.join(root, sinks.network), JSON.stringify({ ...network, status: 201 }) + '\n');
        checksSinceFlush = 0;
      },
    })).rejects.toBe(cancelled);
    expect(run).not.toHaveBeenCalled();
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('matches many addresses without counting the cost of each call', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-many-')));
  const run = vi.spyOn(Script.prototype, 'runInContext');
  try {
    const sinks = { network: 'network.ndjson' };
    const result = await evaluateFlowCheck({ command: 'expect.network', urlMatches: '/orders$', min: 20_000 }, 0, {
      repoRoot: root, signal: new AbortController().signal, sinks, flowStart: {}, page: samplePage(),
      flushEvents: () => writeFile(path.join(root, sinks.network), Array.from({ length: 20_000 }, (_, index) =>
        `${JSON.stringify({ ...network, url: `https://test.local/api/${index}/orders`, status: 201 })}\n`,
      ).join('')),
    });
    expect(result).toMatchObject({ actual: 20_000, passed: true });
    expect(run.mock.calls.length).toBeLessThanOrEqual(100);
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const partialCapture = { ts, source: 'browser', type: 'network-capture-partial', reason: 'chromium-child-target' };
it.each([
  { rows: [{ ...network, outcomeUnavailable: true }], min: 1, actual: 0, passed: false },
  { rows: [{ ...network, status: 201, failureText: 'Test interruption', interrupted: true }], min: 1, actual: 0, passed: false },
  { rows: [{ ...network, status: 201 }, partialCapture], min: 1, actual: 1, passed: true },
  { rows: [{ ...network, status: 201 }, partialCapture], min: 2, actual: 1, passed: false },
])('checks the confirmed network minimum $min against $actual matches', async ({ rows, min, actual, passed }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-partial-'));
  try {
    const repoRoot = await realpath(root);
    const sinks = { network: 'network.ndjson' };
    const result = await evaluateFlowCheck({ command: 'expect.network', urlContains: '/api/orders', status: '2xx', min }, 0, {
      repoRoot, page: samplePage(), signal: new AbortController().signal, sinks, flowStart: {},
      flushEvents: () => writeFile(path.join(repoRoot, sinks.network), rows.map(row => JSON.stringify(row) + '\n').join('')),
    });
    expect(result).toMatchObject({ actual, passed });
    if (!passed) expect(formatFailedFlowAssertion(result, result.diagnostic)).toContain(`got ${actual} (capture was partial).`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('compares the full value and bounds only the redacted stored text', async () => {
  const selector = 'h1';
  const credential = ['ghp', 'TestCredentialForRedaction'].join('_');
  const actual = `Bearer ${credential} ${'x'.repeat(210)} suffix`;
  const step = parseBrowserFlow({ version: 1, steps: [{ command: 'expect.text', selector, contains: 'suffix' }] }).steps[0] as FlowExpectStep;
  const result = await evaluateFlowCheck(step, 0, {
    page: samplePage(actual),
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result.passed).toBe(true);
  expect(result.actual).toContain('Bearer [REDACTED]');
  expect(result.actual).not.toContain(credential);
  expect(result.actual).toHaveLength(200);
});

it('suppresses page evidence and string expectations when the controls cannot be sampled', async () => {
  const value = ['test', 'unreadable'].join('-');
  const result = await evaluateFlowCheck({ command: 'expect.text', selector: 'main', equals: value }, 0, {
    page: { mainFrame: () => { throw new Error(value); } } as unknown as Page,
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result).toMatchObject({ actual: null, expected: { equals: '[REDACTED]' }, passed: false, diagnostic: 'observation-failed' });
  expect(formatFailedFlowAssertion(result, result.diagnostic)).not.toContain(value);
});

it.each([
  ['a network check', { command: 'expect.network', urlContains: '/api/orders' }],
  ['an address check', { command: 'expect.url', contains: '/orders' }],
  ['a count check', { command: 'expect.count', selector: 'li', equals: 2 }],
] as const)('keeps the result of %s and hides its text while the page navigates', async (_name, step) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devroll-flow-sample-')));
  try {
    const page = {
      mainFrame: () => { throw new Error('Execution context was destroyed.'); },
      url: () => 'https://test.local/orders',
      locator: () => ({ count: async () => 2 }),
    } as unknown as Page;
    const result = await evaluateFlowCheck(step as FlowExpectStep, 0, {
      page, signal: new AbortController().signal, repoRoot: root, sinks: { network: 'network.ndjson' }, flowStart: {},
      flushEvents: () => writeFile(path.join(root, 'network.ndjson'), JSON.stringify({ ...network, status: 201 }) + '\n'),
    });
    expect(result.passed).toBe(true);
    expect(result.diagnostic).toBeUndefined();
    expect(JSON.stringify([result.expected, result.actual])).not.toContain('orders');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['address', { command: 'expect.url', contains: '/orders', timeoutMs: 50 }],
  ['count', { command: 'expect.count', selector: 'li', equals: 2, timeoutMs: 50 }],
] as const)('keeps a passing %s when the form values are not read before the deadline', async (_name, step) => {
  const page = Object.assign(samplePage(), {
    mainFrame: () => ({ _connection: { toImpl: () => ({ selectors: {
      _parseSelector: () => ({ world: 'utility' }), callOnSelector: () => new Promise(() => {}),
    } }) } }),
    url: () => 'https://test.local/orders',
    locator: () => ({ count: async () => 2 }),
  });
  const result = await evaluateFlowCheck(step as FlowExpectStep, 0, {
    page, signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result.passed).toBe(true);
  expect(JSON.stringify([result.expected, result.actual])).not.toContain('orders');
});

it('uses the newly read address if the deadline ends while its form values are still pending', async () => {
  const before = 'https://test.local/orders';
  const after = 'https://test.local/cart';
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let frameReads = 0;
  const page = Object.assign(samplePage(after), {
    url: () => before,
    frames: () => {
      const pending = ++frameReads === 2;
      if (pending) setImmediate(() => deadline.abort());
      const frame = { _connection: { toImpl: () => ({ selectors: {
        callOnSelector: () => pending ? new Promise(() => {}) : Promise.resolve({ result: [] }),
      } }) } };
      return [frame, frame];
    },
  });
  try {
    await expect(evaluateFlowCheck({ command: 'expect.url', equals: before, timeoutMs: 100 }, 0, {
      page, signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
    })).resolves.toMatchObject({ actual: '[REDACTED]', passed: false });
    expect(frameReads).toBe(2);
  } finally { timeout.mockRestore(); }
});

it('keeps an unchanged address readable when the deadline ends during a later read', async () => {
  const address = 'https://test.local/cart';
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let reads = 0;
  const page = Object.assign(samplePage(), {
    url: () => address,
    mainFrame: () => ({ _connection: { toImpl: () => ({ selectors: {
      _parseSelector: () => ({ world: 'utility' }),
      callOnSelector: () => {
        if (++reads === 1) return Promise.resolve({ result: { value: address, formValues: [] } });
        setImmediate(() => deadline.abort());
        return new Promise(() => {});
      },
    } }) } }),
  });
  try {
    const equals = 'https://test.local/orders';
    await expect(evaluateFlowCheck({ command: 'expect.url', equals }, 0, {
      page, signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
    })).resolves.toMatchObject({ actual: address, expected: { equals }, passed: false });
    expect(reads).toBe(2);
  } finally { timeout.mockRestore(); }
});

it('keeps the readable result of an earlier try when the last one runs out of time', async () => {
  let reads = 0;
  const page = Object.assign(samplePage(), {
    mainFrame: () => ({ _connection: { toImpl: () => ({ selectors: {
      _parseSelector: () => ({ world: 'utility' }),
      callOnSelector: () => ++reads === 1 ? Promise.resolve({ result: { value: null, formValues: [] } }) : new Promise(() => {}),
    } }) } }),
    locator: () => ({ count: async () => 2 }),
  });
  const result = await evaluateFlowCheck({ command: 'expect.count', selector: 'li.item', equals: 3, timeoutMs: 1_000 }, 0, {
    page, signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(reads).toBe(2);
  expect(result).toMatchObject({ passed: false, actual: 2, expected: { selector: 'li.item', equals: 3 } });
});

it('suppresses an excerpt containing a short control value after comparing it', async () => {
  const value = ['p', '1', 'n'].join('');
  const result = await evaluateFlowCheck({ command: 'expect.text', selector: 'main', contains: value }, 0, {
    page: samplePage(`Test code: ${value}`, [value]),
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result).toMatchObject({ actual: '[REDACTED]', expected: { contains: '[REDACTED]' }, passed: true });
});

it('leaves out a form value of an embedded frame', async () => {
  const value = ['test', 'embedded', 'value'].join('-');
  const result = await evaluateFlowCheck({ command: 'expect.text', selector: 'main', contains: value }, 0, {
    page: samplePage(`Signed in with ${value} today`, [], [[], [value]]),
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result).toMatchObject({ actual: 'Signed in with [REDACTED] today', expected: { contains: '[REDACTED]' }, passed: true });
});

it('reads the form values of the frames before the page text', async () => {
  const value = ['test', 'embedded', 'value'].join('-');
  const page = samplePage(null, [], [[]]);
  let shown: string | null = value;
  const target = (answer: () => Promise<{ value?: string; formValues?: string[] } | string[]>) => ({ _connection: { toImpl: () => ({ selectors: {
    _parseSelector: () => ({ world: 'utility' }), callOnSelector: async () => ({ result: await answer() }),
  } }) } });
  // The field is empty once the page text was read.
  const main = target(async () => { shown = null; return { value: `Signed in with ${value} today`, formValues: [] }; });
  const embedded = target(async () => { await new Promise(resolve => setTimeout(resolve, 20)); return shown ? [shown] : []; });
  const result = await evaluateFlowCheck({ command: 'expect.text', selector: 'main', contains: 'today' }, 0, {
    page: Object.assign(page, { mainFrame: () => main, frames: () => [target(async () => []), embedded] }) as unknown as Page,
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result).toMatchObject({ actual: 'Signed in with [REDACTED] today', passed: true });
});

it.each([
  ['a text', { command: 'expect.text', selector: 'main', contains: 'orders' }, {}],
  ['a text with a short deadline', { command: 'expect.text', selector: 'main', contains: 'orders', timeoutMs: 100 }, {}],
  ['a count', { command: 'expect.count', selector: 'li', equals: 2 }, { locator: () => ({ count: async () => 2 }) }],
] as const)('keeps the result of %s check and leaves its text out when a frame does not answer', async (_name, step, page) => {
  const result = await evaluateFlowCheck(step as FlowExpectStep, 0, {
    page: Object.assign(samplePage('Your orders', [], [undefined]), page),
    signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result.passed).toBe(true);
  expect(result.diagnostic).toBeUndefined();
  expect(Object.values(result.expected)).toContain('[REDACTED]');
  expect(JSON.stringify([result.expected, result.actual])).not.toContain('orders');
});

it.each([
  ['an address', { command: 'expect.url', equals: 'https://test.local/orders' }],
  ['a count', { command: 'expect.count', selector: 'li', equals: 2 }],
] as const)('looks for %s again within a short deadline when a frame does not answer', async (_name, step) => {
  let looks = 0;
  const page = Object.assign(samplePage(null, [], [undefined]), {
    url: () => looks++ ? 'https://test.local/orders' : 'https://test.local/cart',
    locator: () => ({ count: async () => looks++ ? 2 : 0 }),
  });
  const result = await evaluateFlowCheck({ ...step, timeoutMs: 800 }, 0, {
    page, signal: new AbortController().signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  });
  expect(result.passed).toBe(true);
});

it('preserves cancellation when an in-flight selector observation rejects', async () => {
  const controller = new AbortController();
  const canceled = new Error('Test flow canceled.');
  await expect(evaluateFlowCheck({ command: 'expect.count', selector: 'input{', equals: 1 }, 0, {
    page: Object.assign(samplePage(), { locator: () => ({ count: async () => {
      controller.abort(canceled);
      throw new Error('Test browser retired the selector.');
    } }) }),
    signal: controller.signal, repoRoot: '.', sinks: {}, flowStart: {}, flushEvents: async () => {},
  })).rejects.toBe(canceled);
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
