import { setTimeout as delay } from 'node:timers/promises';
import { createContext, Script } from 'node:vm';
import type { Page } from 'playwright';
import { readPageWithFormValues } from '../browser-runner/flow-page-read.js';
import { readSemanticFlowCheck } from '../browser-runner/semantic-find.js';
import { createProbefnError } from '../contracts/errors.js';
import type { JsonObject } from '../contracts/envelopes.js';
import { createCheckpointValueRedactor } from '../core/checkpoint-redaction.js';
import {
  FLOW_ASSERTION_EVENT_LIMIT,
  FLOW_ASSERTION_TEXT_LIMIT,
  type FlowAssertion,
  type FlowAssertionEvent,
  type FlowExpectStep,
} from '../contracts/flow-expect.js';
import {
  NETWORK_CAPTURE_PARTIAL_EVENT_TYPE,
  NETWORK_REQUEST_EVENT_TYPE,
  networkRequestEventSchema,
} from '../contracts/events.js';
import { iterateEventSinkFamily, type EventPosition } from '../storage/event-reader.js';
import { isAuthProfileArtifactPath } from '../storage/export-filters.js';
import { redactSensitiveData } from '../storage/redaction.js';

export type CheckEventSink = 'console' | 'page-errors' | 'network';
export type FlowEventPositions = Partial<Record<CheckEventSink, EventPosition>>;

const EVENT_RECORD_LIMIT = 1024 * 1024;
const RETRY_INTERVAL_MS = 50;
const SAMPLE_LIMIT_MS = 2000;
const PATTERN_LIMIT_MS = 1000;
const PATTERN_BATCH_SIZE = 256;
const testPattern = new Script(`(() => {
  const matcher = new RegExp(pattern);
  return Array.from(urls, url => matcher.test(url));
})()`);

class PatternTimeout extends Error {}

/** Tests addresses against a flow's pattern, which may take PATTERN_LIMIT_MS for the whole check. */
function createPatternTest(pattern: string): (urls: string[]) => boolean[] {
  const context = createContext({ pattern, urls: [] });
  let remaining = PATTERN_LIMIT_MS;
  return urls => {
    context.urls = urls;
    const started = performance.now();
    try {
      if (remaining >= 1) return testPattern.runInContext(context, { timeout: Math.ceil(remaining) }) as boolean[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    } finally {
      // Entering the context costs a fraction of a millisecond, which many short addresses would add up.
      remaining -= Math.max(0, performance.now() - started - 1);
    }
    throw new PatternTimeout();
  };
}

function readFlowEvents(repoRoot: string, sink: string, start?: EventPosition) {
  return iterateEventSinkFamily(repoRoot, sink, {
    requireContainedFiles: true,
    allowMissingAnchor: true,
    maxRecordBytes: EVENT_RECORD_LIMIT,
    ...(start ? { start } : {}),
  });
}

export async function captureFlowEventPositions(
  repoRoot: string,
  sinks: Partial<Record<CheckEventSink, string>>,
  signal: AbortSignal,
  start: FlowEventPositions = {},
): Promise<FlowEventPositions> {
  const positions = { ...start };
  for (const kind of ['console', 'page-errors', 'network'] as const) {
    const sink = sinks[kind];
    if (!sink) continue;
    for await (const event of readFlowEvents(repoRoot, sink, start[kind])) {
      signal.throwIfAborted();
      assertCompleteEvent(event);
      positions[kind] = event.nextPosition!;
    }
  }
  return positions;
}

function assertCompleteEvent(event: { nextPosition?: EventPosition; payload: Record<string, unknown> }) {
  if (!event.nextPosition?.terminated || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'A flow check encountered an incomplete event record.' });
  }
}

type CheckDiagnostic = 'partial-capture' | 'observation-failed' | 'pattern-timeout';
type Observation = Pick<FlowAssertion, 'actual' | 'passed' | 'evidence'> & { diagnostic?: CheckDiagnostic };
type BoundedObservation = Observation & Pick<FlowAssertion, 'expected'>;
type EventCheck = Extract<FlowExpectStep, { command: 'expect.network' | 'expect.noConsoleErrors' }>;
type PageCheck = Exclude<FlowExpectStep, EventCheck>;

interface FlowCheckOptions {
  page: Page;
  signal: AbortSignal;
  repoRoot: string;
  sinks: Partial<Record<CheckEventSink, string>>;
  flowStart: FlowEventPositions;
  previousStepStart?: FlowEventPositions;
  flushEvents: () => Promise<void>;
}

export async function evaluateFlowCheck(step: FlowExpectStep, stepIndex: number, options: FlowCheckOptions): Promise<FlowAssertion & { diagnostic?: CheckDiagnostic }> {
  const { signal } = options;
  signal.throwIfAborted();
  let observed: BoundedObservation | undefined;
  if (step.command === 'expect.network' || step.command === 'expect.noConsoleErrors') {
    await options.flushEvents();
    signal.throwIfAborted();
    const events = await checkEvents(step, options).catch(patternTimeout);
    if (step.command === 'expect.noConsoleErrors') observed = { ...events, expected: expectedValue(step) };
    else observed = boundObservation(step, events, await Promise.race([
      readFormValues(options.page), delay(SAMPLE_LIMIT_MS, undefined, { signal, ref: false }),
    ]));
  } else {
    try {
      observed = await retryPageCheck(step, options.page, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PatternTimeout) observed = boundObservation(step, patternTimeout(error));
    }
  }
  signal.throwIfAborted();
  return {
    stepIndex,
    command: step.command,
    ...(observed ?? boundObservation(step, { actual: null, passed: false, evidence: {}, diagnostic: 'observation-failed' })),
  };
}

function patternTimeout(error: unknown): Observation {
  if (!(error instanceof PatternTimeout)) throw error;
  return { actual: null, passed: false, evidence: {}, diagnostic: 'pattern-timeout' };
}

function boundObservation(step: FlowExpectStep, observation: Observation, formValues?: string[]): BoundedObservation {
  const redact = formValues && createCheckpointValueRedactor(new Set(formValues), [], { literalMarkers: true });
  // The checkpoint matches short values as whole fields. Suppress flow excerpts that contain a copy of one.
  const short = formValues?.map(normalizeWhitespace).filter(value => value.length > 0 && value.length < 8);
  const bound = (value: string) => {
    if (!redact || isAuthProfileArtifactPath(value)) return '[REDACTED]';
    if (short?.length) {
      const normalized = normalizeWhitespace(value);
      if (short.some(sample => normalized.includes(sample))) return '[REDACTED]';
    }
    return redactSensitiveData(redact(value).value).value.slice(0, FLOW_ASSERTION_TEXT_LIMIT);
  };
  return {
    ...observation,
    expected: Object.fromEntries(Object.entries(expectedValue(step)).map(([key, value]) => [
      key, typeof value === 'string' ? bound(value) : value,
    ])),
    actual: typeof observation.actual === 'string' ? bound(observation.actual) : observation.actual,
  };
}

function expectedValue(step: FlowExpectStep): JsonObject {
  switch (step.command) {
    case 'expect.network':
      return {
        ...(step.urlContains !== undefined ? { urlContains: step.urlContains } : { urlMatches: step.urlMatches! }),
        ...(step.method !== undefined ? { method: step.method } : {}),
        ...(step.status !== undefined ? { status: step.status } : {}),
        min: step.min ?? 1,
      };
    case 'expect.noConsoleErrors':
      return { since: step.since ?? 'flow' };
    case 'expect.url':
      if (step.equals !== undefined) return { equals: step.equals };
      if (step.contains !== undefined) return { contains: step.contains };
      return { matches: step.matches! };
    case 'expect.count':
      return { selector: step.selector, equals: step.equals };
    default: {
      const target: JsonObject = step.selector !== undefined ? { selector: step.selector } : { query: step.query! };
      if (step.command !== 'expect.text') return target;
      return { ...target, ...(step.equals !== undefined ? { equals: step.equals } : { contains: step.contains! }) };
    }
  }
}

async function checkEvents(step: EventCheck, options: FlowCheckOptions): Promise<Observation> {
  const network = step.command === 'expect.network' ? step : undefined;
  const kinds: CheckEventSink[] = network ? ['network'] : ['console', 'page-errors'];
  const sinceStep = step.command === 'expect.noConsoleErrors' && step.since === 'step';
  const positions = sinceStep ? options.previousStepStart : options.flowStart;
  const pattern = network?.urlMatches === undefined ? undefined : createPatternTest(network.urlMatches);
  const events: FlowAssertionEvent[] = [];
  const pending: Array<FlowAssertionEvent & { url: string }> = [];
  let matches = 0;
  let partial = false;
  const countMatch = (record: FlowAssertionEvent) => {
    matches++;
    rememberEvent(events, record);
  };
  const flushPatternBatch = () => {
    if (!pattern || !pending.length) return;
    options.signal.throwIfAborted();
    const results = pattern(pending.map(({ url }) => url));
    for (const [index, record] of pending.entries()) if (results[index]) countMatch(record);
    pending.length = 0;
  };
  const markPartial = (record: FlowAssertionEvent) => {
    flushPatternBatch(); // Keep evidence in the same order as the records.
    partial = true;
    rememberEvent(events, record);
  };
  if (!positions) return { passed: true, actual: 0, evidence: {} }; // No preceding step.

  for (const kind of kinds) {
    const sink = options.sinks[kind];
    if (!sink) throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'A flow check has no event sink.' });
    for await (const record of readFlowEvents(options.repoRoot, sink, positions[kind])) {
      options.signal.throwIfAborted();
      assertCompleteEvent(record);
      const event = record.payload;
      let matched: boolean;
      if (network) {
        if (event.type === NETWORK_CAPTURE_PARTIAL_EVENT_TYPE) {
          markPartial(record);
          continue;
        }
        if (event.type !== NETWORK_REQUEST_EVENT_TYPE) continue;
        const parsed = networkRequestEventSchema.safeParse(event);
        if (!parsed.success) {
          markPartial(record);
          continue;
        }
        const request = parsed.data;
        const status = 'status' in request ? request.status : undefined;
        if ('outcomeUnavailable' in request || ('interrupted' in request && request.interrupted)
          || (status === undefined && 'failureText' in request && request.failureText === 'Response unavailable after request completion')) {
          markPartial(record);
          continue;
        }
        if ((network.method !== undefined && network.method !== request.method) || !statusMatches(network.status, status)) continue;
        if (pattern) {
          pending.push({ url: request.url, relativePath: record.relativePath, lineNumber: record.lineNumber });
          if (pending.length === PATTERN_BATCH_SIZE) flushPatternBatch();
          continue;
        }
        matched = request.url.includes(network.urlContains!);
      } else if (kind === 'console' && event.type === 'console' && typeof event.level === 'string') {
        matched = event.level === 'error';
      } else if (kind === 'page-errors' && event.type === 'page-error') {
        matched = true;
      } else {
        throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'A flow check encountered an unexpected event record.' });
      }
      if (matched) countMatch(record);
    }
  }
  flushPatternBatch();
  const passed = network ? matches >= (network.min ?? 1) : matches === 0;
  return {
    passed,
    actual: matches,
    evidence: events.length ? { events } : {},
    ...(!passed && partial ? { diagnostic: 'partial-capture' } : {}),
  };
}

function rememberEvent(events: FlowAssertionEvent[], { relativePath, lineNumber }: FlowAssertionEvent) {
  if (events.length < FLOW_ASSERTION_EVENT_LIMIT) events.push({ relativePath, lineNumber });
}

function statusMatches(expected: EventCheckStatus, actual: number | undefined): boolean {
  if (expected === undefined) return true;
  if (actual === undefined) return false;
  return typeof expected === 'number' ? expected === actual : Math.floor(actual / 100) === Number(expected[0]);
}

type EventCheckStatus = Extract<EventCheck, { command: 'expect.network' }>['status'];

async function retryPageCheck(step: PageCheck, page: Page, signal: AbortSignal): Promise<BoundedObservation | undefined> {
  const timeout = AbortSignal.timeout(step.timeoutMs ?? 5000);
  const stop = AbortSignal.any([signal, timeout]);
  let latest: BoundedObservation | undefined;
  let latestAddress: string | undefined;
  // A new address replaces the earlier result even before its text can be shown. The same address keeps it readable.
  const remember = (observation: BoundedObservation, address?: string) => {
    if (!latest || observation.passed || address !== latestAddress) latest = observation;
    latestAddress = address;
  };
  let finish!: () => void;
  const expired = new Promise<void>(resolve => { finish = resolve; });
  stop.addEventListener('abort', finish, { once: true });
  if (stop.aborted) finish();
  const urlPattern = step.command === 'expect.url' && step.matches !== undefined ? createPatternTest(step.matches) : undefined;
  try {
    while (!stop.aborted) {
      const result = await Promise.race([observePage(step, page, remember, urlPattern), expired]);
      signal.throwIfAborted();
      if (!result || stop.aborted) break;
      latest = result;
      if (latest.passed || latest.diagnostic) return latest;
      await delay(RETRY_INTERVAL_MS, undefined, { signal: stop }).catch(error => {
        if (!stop.aborted) throw error;
      });
    }
    signal.throwIfAborted();
    return latest;
  } finally {
    stop.removeEventListener('abort', finish);
  }
}

/** Undefined when the page cannot be read, for example while it navigates: the check keeps its result and hides its text. */
async function readFormValues(page: Page, selector = ':root', frameLimitMs?: number): Promise<string[] | undefined> {
  return await (await readPageWithFormValues(page, selector, () => null, undefined, frameLimitMs).catch(() => undefined))?.formValues;
}

/** `remember` gets a result as soon as it is known, its text hidden, in case the step ends before the form values are read. */
async function observePage(step: PageCheck, page: Page, remember: (observation: BoundedObservation, address?: string) => void, urlPattern?: (urls: string[]) => boolean[]): Promise<BoundedObservation> {
  // The page is read after its frames, so a step with a short deadline waits less for a frame that does not answer.
  const frameLimitMs = Math.min(1000, (step.timeoutMs ?? 5000) / 4);
  const observed = (formValues: string[] | undefined, actual: Observation['actual'], passed: boolean) =>
    boundObservation(step, { actual, passed, evidence: {} }, formValues);
  if (step.command === 'expect.url') {
    const matches = (url: string) => urlPattern ? urlPattern([url])[0]! : matchesText(url, step);
    const known = page.url();
    remember(observed(undefined, known, matches(known)), known);
    const { value: url, formValues } = await readPageWithFormValues(page, ':root', () => document.URL, undefined, frameLimitMs)
      .catch(() => ({ value: page.url(), formValues: undefined }));
    const passed = matches(url);
    remember(observed(undefined, url, passed), url);
    return observed(await formValues, url, passed);
  }
  if (step.command === 'expect.text' && step.selector !== undefined) {
    const { value, formValues } = await readPageWithFormValues(page, step.selector, elements => elements[0]?.textContent ?? null, undefined, frameLimitMs);
    remember(observeText(step, value, undefined));
    return observeText(step, value, await formValues);
  }
  if (step.command === 'expect.count' || step.selector !== undefined) {
    let actual: number | null;
    let passed: boolean;
    try {
      const locator = page.locator(step.selector!);
      if (step.command === 'expect.count') {
        const count = await locator.count();
        actual = count || null;
        passed = count === step.equals;
      } else {
        const visible = await locator.filter({ visible: true }).count();
        actual = visible || (await locator.count() ? 0 : null);
        passed = step.command === 'expect.visible' ? visible > 0 : visible === 0;
      }
    } catch {
      return boundObservation(step, { actual: null, passed: false, evidence: {}, diagnostic: 'observation-failed' }, await readFormValues(page, undefined, frameLimitMs));
    }
    remember(observed(undefined, actual, passed));
    return observed(await readFormValues(page, step.selector, frameLimitMs), actual, passed);
  }
  const { candidates, formValues } = await readSemanticFlowCheck(page, step.query!, frameLimitMs);
  if (step.command === 'expect.text') {
    const text = candidates[0]?.element.text ?? null;
    remember(observeText(step, text, undefined));
    return observeText(step, text, await formValues);
  }
  const visible = candidates.filter(({ element }) => element.visible).length;
  const actual = visible || (candidates.length ? 0 : null);
  const passed = step.command === 'expect.visible' ? visible > 0 : visible === 0;
  remember(observed(undefined, actual, passed));
  return observed(await formValues, actual, passed);
}

function observeText(step: Extract<PageCheck, { command: 'expect.text' }>, text: string | null, formValues: string[] | undefined) {
  const actual = text === null ? null : normalizeWhitespace(text);
  const expectation = step.equals !== undefined ? { equals: normalizeWhitespace(step.equals) } : { contains: normalizeWhitespace(step.contains!) };
  return boundObservation(step, { actual, passed: actual !== null && matchesText(actual, expectation), evidence: {} }, formValues);
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function matchesText(actual: string, expected: { equals?: string | undefined; contains?: string | undefined }): boolean {
  return expected.equals !== undefined ? actual === expected.equals : actual.includes(expected.contains!);
}

export function formatFailedFlowAssertion({ stepIndex, command, expected, actual }: FlowAssertion, diagnostic?: CheckDiagnostic): string {
  const escapeControl = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
  const quote = (value: unknown) => JSON.stringify(value).replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl);
  const plain = (value: unknown) => String(value).replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl);
  const target = expected.selector !== undefined ? plain(expected.selector) : quote(expected.query ?? '');
  const prefix = `Step ${stepIndex + 1} (${command}) failed`;
  if (diagnostic === 'observation-failed') {
    return `${prefix}: ${expected.selector !== undefined ? `could not evaluate selector ${target}` : 'could not observe the page'}.`;
  }
  if (diagnostic === 'pattern-timeout') return `${prefix}: the address pattern took longer than ${PATTERN_LIMIT_MS} ms. Simplify it.`;
  const textComparison = expected.equals !== undefined ? `equal ${quote(expected.equals)}` : `contain ${quote(expected.contains ?? '')}`;
  let comparison: string;
  switch (command) {
    case 'expect.url':
      comparison = `the address to ${expected.matches !== undefined ? `match ${quote(expected.matches)}` : textComparison}, got ${quote(actual)}`;
      break;
    case 'expect.visible':
      comparison = `${target} to be visible, got no visible match`;
      break;
    case 'expect.hidden':
      comparison = `${target} to be hidden, got ${actual} visible match${actual === 1 ? '' : 'es'}`;
      break;
    case 'expect.text':
      comparison = `${target} to ${textComparison}, got ${actual === null ? 'no matching element' : quote(actual)}`;
      break;
    case 'expect.count':
      comparison = `${expected.equals} matches for ${target}, got ${actual ?? 0}`;
      break;
    case 'expect.network':
      comparison = `at least ${expected.min} ${expected.method === undefined ? '' : `${plain(expected.method)} `}request${expected.min === 1 ? '' : 's'} ${expected.urlMatches !== undefined ? `matching ${quote(expected.urlMatches)}` : `containing ${quote(expected.urlContains)}`}${expected.status === undefined ? '' : ` with status ${expected.status}`}, got ${actual}`;
      break;
    case 'expect.noConsoleErrors':
      comparison = `no console or page errors, got ${actual}`;
      break;
  }
  return `${prefix}: expected ${comparison}${diagnostic === 'partial-capture' ? ' (capture was partial)' : ''}.`;
}
