import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';
import { createLocatorForElement, findSemanticCandidates } from '../browser-runner/index.js';
import { createProbefnError } from '../contracts/errors.js';
import type { JsonObject } from '../contracts/envelopes.js';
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

export function readFlowEvents(repoRoot: string, sink: string, start?: EventPosition) {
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

type Observation = Pick<FlowAssertion, 'actual' | 'passed' | 'evidence'>;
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

export async function evaluateFlowCheck(step: FlowExpectStep, stepIndex: number, options: FlowCheckOptions): Promise<FlowAssertion> {
  const { signal } = options;
  signal.throwIfAborted();
  const expected = expectedValue(step);
  let observed: Observation;
  if (step.command === 'expect.network' || step.command === 'expect.noConsoleErrors') {
    await options.flushEvents();
    signal.throwIfAborted();
    observed = await checkEvents(step, options);
  } else {
    observed = await retryPageCheck(step, options.page, signal);
  }
  signal.throwIfAborted();
  // Compare the original values, then redact before truncating for display or storage.
  return {
    stepIndex,
    command: step.command,
    expected: Object.fromEntries(Object.entries(expected).map(([key, value]) => [
      key, typeof value === 'string' ? boundedText(value) : value,
    ])),
    ...observed,
    actual: typeof observed.actual === 'string' ? boundedText(observed.actual) : observed.actual,
  };
}

function boundedText(value: string): string {
  if (isAuthProfileArtifactPath(value)) return '[REDACTED]';
  return redactSensitiveData(value).value.slice(0, FLOW_ASSERTION_TEXT_LIMIT);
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
  const pattern = network?.urlMatches === undefined ? undefined : new RegExp(network.urlMatches);
  const events: FlowAssertionEvent[] = [];
  let matches = 0;
  let partial = false;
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
          partial = true;
          rememberEvent(events, record);
          continue;
        }
        if (event.type !== NETWORK_REQUEST_EVENT_TYPE) continue;
        const parsed = networkRequestEventSchema.safeParse(event);
        if (!parsed.success) {
          partial = true;
          rememberEvent(events, record);
          continue;
        }
        const request = parsed.data;
        if ('outcomeUnavailable' in request || ('interrupted' in request && request.interrupted)) continue;
        const status = 'status' in request ? request.status : undefined;
        if (status === undefined && 'failureText' in request
          && request.failureText === 'Response unavailable after request completion') continue;
        matched = (pattern ? pattern.test(request.url) : request.url.includes(network.urlContains!))
          && (network.method === undefined || network.method === request.method)
          && statusMatches(network.status, status);
      } else if (kind === 'console' && event.type === 'console' && typeof event.level === 'string') {
        matched = event.level === 'error';
      } else if (kind === 'page-errors' && event.type === 'page-error') {
        matched = true;
      } else {
        throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'A flow check encountered an unexpected event record.' });
      }
      if (matched) {
        matches++;
        rememberEvent(events, record);
      }
    }
  }
  return {
    passed: network ? !partial && matches >= (network.min ?? 1) : matches === 0,
    actual: matches,
    evidence: events.length ? { events } : {},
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

async function retryPageCheck(step: PageCheck, page: Page, signal: AbortSignal): Promise<Observation> {
  const timeout = AbortSignal.timeout(step.timeoutMs ?? 5000);
  const stop = AbortSignal.any([signal, timeout]);
  let latest: Observation = { actual: null, passed: false, evidence: {} };
  let finish!: () => void;
  const expired = new Promise<void>(resolve => { finish = resolve; });
  stop.addEventListener('abort', finish, { once: true });
  if (stop.aborted) finish();
  const urlPattern = step.command === 'expect.url' && step.matches !== undefined ? new RegExp(step.matches) : undefined;
  try {
    while (!stop.aborted) {
      const result = await Promise.race([observePage(step, page, urlPattern), expired]);
      signal.throwIfAborted();
      if (!result || stop.aborted) break;
      latest = result;
      if (latest.passed) return latest;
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

async function observePage(step: PageCheck, page: Page, urlPattern?: RegExp): Promise<Observation> {
  const observed = (actual: Observation['actual'], passed: boolean): Observation => ({ actual, passed, evidence: {} });
  if (step.command === 'expect.url') {
    const url = page.url();
    return observed(url, urlPattern ? urlPattern.test(url) : matchesText(url, step));
  }
  if (step.command === 'expect.count') {
    const count = await page.locator(step.selector).count();
    return observed(count || null, count === step.equals);
  }
  const locators = step.selector !== undefined
    ? [page.locator(step.selector)]
    : (await findSemanticCandidates(page, step.query!)).map(candidate => createLocatorForElement(page, candidate.element));

  if (step.command === 'expect.text') {
    for (const locator of locators) {
      const text = await locator.first().evaluateAll(elements => elements[0]?.textContent ?? null);
      if (text === null) continue;
      const normalized = normalizeWhitespace(text);
      const expectation = step.equals !== undefined ? { equals: normalizeWhitespace(step.equals) } : { contains: normalizeWhitespace(step.contains!) };
      return observed(normalized, matchesText(normalized, expectation));
    }
    return observed(null, false);
  }

  const locator = locators.reduce<Locator | undefined>((combined, next) => combined ? combined.or(next) : next, undefined);
  if (!locator) return observed(null, step.command === 'expect.hidden');
  const visible = await locator.filter({ visible: true }).count();
  if (visible) return observed(visible, step.command === 'expect.visible');
  return observed(await locator.count() ? 0 : null, step.command === 'expect.hidden');
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function matchesText(actual: string, expected: { equals?: string | undefined; contains?: string | undefined }): boolean {
  return expected.equals !== undefined ? actual === expected.equals : actual.includes(expected.contains!);
}

export function formatFailedFlowAssertion({ stepIndex, command, expected, actual }: FlowAssertion): string {
  const escapeControl = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
  const quote = (value: unknown) => JSON.stringify(value).replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl);
  const plain = (value: unknown) => String(value).replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl);
  const target = expected.selector !== undefined ? plain(expected.selector) : quote(expected.query ?? '');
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
  return `Step ${stepIndex + 1} (${command}) failed: expected ${comparison}.`;
}
