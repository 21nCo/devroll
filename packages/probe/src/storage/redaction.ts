import { createProbefnError } from '../contracts/errors.js';
import type { JsonObject, JsonValue } from '../contracts/envelopes.js';

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /(authorization|cookie|set-cookie|token|secret|password|api[_-]?key|session)/i;
const PROBEFN_ID_KEYS = new Set(['sessionId', 'runId', 'checkpointId', 'sinkId', 'profileId']);
// The value ends at a word; padding and other filling characters after that word belong to it.
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+\b[~+/=-]*/gi;
const BASIC_PATTERN = /\b((?:Basic\s+)+)([\da-z+/]+={0,2})/gi;
const SENSITIVE_ASSIGNMENT_KEY = /AUTHORIZATION|KEY|TOKEN|SECRET|PASSWORD|COOKIE|SESSION/i;
const SECRET_VALUE_PATTERN =
  /\b(?:(sk_(?:live|test)_|ghp_)[A-Za-z0-9]+|(xox[baprs]-)[A-Za-z0-9-]+)\b/g;

export interface RedactionResult<TValue> {
  value: TValue;
  redactionCount: number;
  redactedPaths: string[];
}

export function isSensitiveDataKey(key: string, keepProbefnIds = true): boolean {
  return !(keepProbefnIds && PROBEFN_ID_KEYS.has(key)) && SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Probe's own reports keep its ID keys readable. Pass `keepProbefnIds: false` for data
 * that an application supplies, where a `sessionId` can be an authentication session.
 */
export function redactSensitiveData<TValue>(
  input: TValue, { keepProbefnIds = true }: { keepProbefnIds?: boolean } = {},
): RedactionResult<TValue> {
  const seen = new WeakSet<object>();
  const redactedPaths: string[] = [];
  let redactionCount = 0;

  const walk = (value: unknown, currentPath: string): unknown => {
    if (typeof value === 'string') {
      const redactedValue = redactString(value);
      if (redactedValue !== value) {
        redactionCount += 1;
        redactedPaths.push(currentPath || '$');
      }
      return redactedValue;
    }

    if (value === null || typeof value !== 'object') {
      return value;
    }

    if (seen.has(value)) {
      throw createProbefnError({
        code: 'E_REDACTION_FAILURE',
        message: 'Redaction pipeline failed before sensitive data could be persisted safely.',
        retryable: false,
        details: {
          path: currentPath || '$',
        },
      });
    }

    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item, index) => walk(item, `${currentPath}[${index}]`));
    }

    const result: JsonObject = {};

    for (const [key, nestedValue] of Object.entries(value)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;

      if (isSensitiveDataKey(key, keepProbefnIds)) {
        if (nestedValue !== REDACTED) {
          redactionCount += 1;
          redactedPaths.push(nextPath);
        }
        result[key] = REDACTED;
        continue;
      }

      result[key] = walk(nestedValue, nextPath) as JsonValue;
    }

    return result;
  };

  return {
    value: walk(input, '') as TValue,
    redactionCount,
    redactedPaths,
  };
}

// An ordinary word such as "Overview" can decode to bytes with a colon.
const ORDINARY_WORD = /^[A-Z]?[a-z]+$/;
// Tells malformed UTF-8 apart from a replacement character that the payload encodes.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The user name and password in a Basic payload, or undefined when the text is not one. */
export function decodeBasicPair(payload: string): string | undefined {
  if (!/^[\da-z+/]+={0,2}$/i.test(payload)) return undefined;
  const bytes = Buffer.from(payload, 'base64');
  const canonical = bytes.toString('base64');
  if (payload !== canonical && payload !== canonical.replace(/=+$/, '')) return undefined;
  let pair: string;
  try { pair = utf8.decode(bytes); } catch {
    // btoa() writes one byte for each character.
    pair = bytes.toString('latin1');
    if (/[\x80-\x9f]/.test(pair) || ORDINARY_WORD.test(payload)) return undefined;
  }
  if (pair.startsWith(':') && ORDINARY_WORD.test(payload)) return undefined;
  // eslint-disable-next-line no-control-regex -- a pair with control characters is not text
  return pair.includes(':') && /[^\s:]/.test(pair) && !/[\x00-\x1f\x7f]/.test(pair) ? pair : undefined;
}

const AUTHORIZATION_NAME = /authorization[\w-]*/gi;
const NAME_SEPARATOR = /\\*["'`]?\s*[:=]+>?/y;
const PROXY_NAME = /proxy[-_]/iy;
const AUTHORIZATION_SCHEMES = /\s*(?:(?:Basic|Bearer|Digest|DPoP|Hawk|Negotiate|NTLM|OAuth|ApiKey|Token|AWS4-HMAC-SHA256)\s+)+/iy;
// The payload of these is one word. Its padding before a quote is not the start of a parameter.
const ONE_WORD_SCHEME = /(?:Basic|Bearer|DPoP|Negotiate|NTLM)\s+$/i;
const BLANKS = /[ \t]*/y;
// The name of a parameter of a scheme such as Digest, after the comma that separates it from the one before.
const PARAMETER_NAME = /[ \t]*(?:[,;]\s*)*[\w-]+(\*?)[ \t]*=[ \t]*/y;
const PARAMETER_VALUE = /[^\s"'`,]*[^\s"'`,;]/y;
const EXTENDED_PARAMETER_VALUE = /[^\s"`,]*[^\s"`,;]/y;
// One word, without the punctuation of the sentence or list after it.
const AUTHORIZATION_WORD = /[^\s"'`]*[^\s"'`,;]/y;

const readAt = (pattern: RegExp, value: string, start: number): RegExpExecArray | null => {
  pattern.lastIndex = start;
  return pattern.exec(value);
};

/** Read the string that opens at `start`. Without a closing quote it goes on up to the end of the line. */
function readQuoted(value: string, start: number): { start: number; end: number; next: number } | undefined {
  const opening = readAt(/(\\*)(["'`])/y, value, start);
  if (!opening) return undefined;
  const depth = opening[1]!.length;
  const inner = start + opening[0].length;
  const marks = /(\\*)(["'`])|\r?\n([ \t]?)/g;
  marks.lastIndex = inner;
  let lineEnd: number | undefined;
  for (let mark = marks.exec(value); mark; mark = marks.exec(value)) {
    if (mark[2] === opening[2]) {
      // Each level of quoting doubles the backslashes, and fewer than the opening ones close a string around this one.
      const escapes = mark[1]!.length;
      if (escapes < depth) return { start: inner, end: mark.index, next: mark.index };
      if (escapes % (2 * (depth + 1)) === depth) {
        return { start: inner, end: mark.index + escapes - depth, next: mark.index + mark[0].length };
      }
    } else if (mark[2] === undefined) {
      lineEnd ??= mark.index;
      // Only an indented line can go on with the value.
      if (!mark[3]) break;
    }
  }
  lineEnd ??= value.length;
  return { start: inner, end: lineEnd, next: lineEnd };
}

/** The end of the list or object that opens at `start`, or of the line when it does not close there. */
function bracketEnd(value: string, start: number): number {
  const marks = /[[\]{}\r\n]|\\*["'`]/g;
  marks.lastIndex = start;
  let depth = 0;
  for (let mark = marks.exec(value); mark; mark = marks.exec(value)) {
    if (/[\r\n]/.test(mark[0])) return mark.index;
    if (/[[{]/.test(mark[0])) depth++;
    else if (!/[\]}]/.test(mark[0])) marks.lastIndex = readQuoted(value, mark.index)!.next;
    else if (--depth === 0) return marks.lastIndex;
  }
  return value.length;
}

/** The end of the parameters that start at `start`, or `start` when there are none. Text without quotes ends at `bound`. */
function parametersEnd(value: string, start: number, bound: (from: number) => number): number {
  let end = start;
  for (let name = readAt(PARAMETER_NAME, value, end); name; name = readAt(PARAMETER_NAME, value, end)) {
    const from = end + name[0].length;
    if (from > bound(end)) break;
    const pattern = name[1] ? EXTENDED_PARAMETER_VALUE : PARAMETER_VALUE;
    end = readQuoted(value, from)?.next ?? from + (readAt(pattern, value.slice(from, bound(from)), 0)?.[0].length ?? 0);
  }
  return end;
}

/**
 * Find the values of names with "authorization" in event text. The name of a known scheme stays readable. Of any other
 * value both parts are masked, since either can be the credential. A mask from an earlier pass ends the value.
 */
function* authorizationRanges(value: string): Iterable<RedactionRange> {
  const names: Array<{ index: number; valueStart: number }> = [];
  for (const { index, 0: name } of value.matchAll(AUTHORIZATION_NAME)) {
    const separator = readAt(NAME_SEPARATOR, value, index + name.length);
    if (separator) names.push({ index, valueStart: separator.index + separator[0].length });
  }
  let next = 0;
  /** Where the next name starts. It is asked for ascending positions only. */
  const bound = (from: number) => {
    while (next < names.length && names[next]!.index < from) next++;
    return names[next]?.index ?? value.length;
  };
  let last = 0;
  for (const { index, valueStart } of names) {
    if (index < last) continue;
    let start = valueStart;
    for (let part = 0; part < 2; part++) {
      const schemes = readAt(AUTHORIZATION_SCHEMES, value, start)?.[0];
      const gap = schemes ?? readAt(BLANKS, value, start)![0];
      if (part && !gap) break;
      start += gap.length;
      if (value.startsWith(REDACTED, start) || start + (readAt(PROXY_NAME, value, start)?.[0].length ?? 0) === bound(start)) break;
      const quoted = readQuoted(value, start);
      if (quoted) {
        const inner = quoted.start + (readAt(AUTHORIZATION_SCHEMES, value, quoted.start)?.[0].length ?? 0);
        yield { start: inner < quoted.end ? inner : quoted.start, end: quoted.end };
        last = quoted.next;
        break;
      }
      if (/[[{]/.test(value.charAt(start))) {
        yield { start, end: last = bracketEnd(value, start) };
        break;
      }
      const parameters = schemes && ONE_WORD_SCHEME.test(schemes) ? start : parametersEnd(value, start, bound);
      const end = parameters > start ? parameters
        : start + (readAt(AUTHORIZATION_WORD, value.slice(start, bound(start)), 0)?.[0].length ?? 0);
      if (end === start) break;
      yield { start, end: last = end };
      if (schemes || parameters > start) break;
      start = end;
    }
  }
}

function redactString(value: string): string {
  const bearer = value.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  const basic = bearer.replace(BASIC_PATTERN, (match, prefix: string, payload: string) => decodeBasicPair(payload) ? prefix + REDACTED : match);
  const headers = applyRedactions(basic, authorizationRanges(basic)).value;
  // The pass before this one has read the names with "authorization".
  const assignments = applyRedactions(headers, assignmentRanges(headers, true, undefined, /authorization/i)).value;
  return assignments.replace(SECRET_VALUE_PATTERN, REDACTED);
}

export interface RedactionRange {
  start: number;
  end: number;
}

interface CredentialRange extends RedactionRange {
  prefixStart?: number;
  payloadStart?: number;
}

export interface SnapshotCredentialSpan extends RedactionRange {
  prefixStart: number;
}

interface SnapshotCredentialCollector {
  limit?(prefixStart: number, payloadStart: number): number;
  ranges: SnapshotCredentialSpan[] | undefined;
}

/** Whether an attribute with this name has its whole value masked. */
export function isSensitiveAttributeName(name: string): boolean {
  return SENSITIVE_ASSIGNMENT_KEY.test(name) || SENSITIVE_KEY_PATTERN.test(name);
}

/** Mask the whole value under a sensitive name. Otherwise mask its credentials, which a caller may have found already. */
export function snapshotAttributeRedactions(
  name: string, value: string, credentials?: RedactionRange[],
): RedactionRange[] {
  if (isSensitiveAttributeName(name)) return value && value !== REDACTED ? [{ start: 0, end: value.length }] : [];
  return credentials ?? snapshotTextRedactions(value);
}

function* assignmentRanges(
  value: string, preserveQuotes = false, limit?: SnapshotCredentialCollector['limit'], except?: RegExp,
): Iterable<CredentialRange> {
  const assignmentKey = /\w+/g;
  const whitespace = /\s/;
  const readEnd = (start: number, bound: number) => {
    let end = start;
    while (end < bound && !whitespace.test(value[end]!)) end++;
    return end;
  };
  for (let key = assignmentKey.exec(value); key; key = assignmentKey.exec(value)) {
    const valueStart = assignmentKey.lastIndex + 1;
    if (value[valueStart - 1] !== '=' || valueStart >= value.length || whitespace.test(value[valueStart]!)
      || !SENSITIVE_ASSIGNMENT_KEY.test(key[0]) || except?.test(key[0])) continue;
    const quote = value.charAt(valueStart);
    if (preserveQuotes && (quote === '"' || quote === "'")) {
      let end = valueStart + 1;
      const bound = end < value.length ? Math.min(value.length, limit?.(key.index, end) ?? value.length) : end;
      while (end < bound && value[end] !== quote) {
        end += value[end] === '\\' && end + 1 < bound ? 2 : 1;
      }
      if (end < bound) {
        assignmentKey.lastIndex = readEnd(end + 1, bound);
        // Only preserve quotes around a complete, nonempty quoted value.
        yield assignmentKey.lastIndex > end + 1 || end === valueStart + 1
          ? { start: valueStart, end: assignmentKey.lastIndex, prefixStart: key.index }
          : { start: valueStart + 1, end, prefixStart: key.index };
        continue;
      }
    }
    const bound = Math.min(value.length, limit?.(key.index, valueStart) ?? value.length);
    // Resume at the scope boundary, including when the next node starts with
    // another assignment and there is no intervening whitespace.
    assignmentKey.lastIndex = readEnd(valueStart, bound);
    yield { start: valueStart, end: assignmentKey.lastIndex, prefixStart: key.index };
  }
}

export function redactSnapshotText(
  value: string, formValueRanges: readonly RedactionRange[] = [],
): { value: string; redactionCount: number } {
  return applyRedactions(value, snapshotTextRedactions(value, formValueRanges));
}

const WORD_CHARACTER = /\w/;
const BEARER_FILLING = /[~+/=-]/;

// A markup edge can supply a word boundary without interrupting a credential.
// Reuse each value run's end for prefixes inside that run to keep the scan linear.
function* credentialRangesAtSpanEdges(
  value: string,
  edges: ReadonlySet<number>,
  prefix: RegExp,
  payload: RegExp,
  bearer = false,
): Iterable<CredentialRange> {
  let runEnd = 0;
  let end = 0;
  for (const match of value.matchAll(prefix)) {
    const index = match.index;
    if (index > 0 && WORD_CHARACTER.test(value.charAt(index - 1)) && !edges.has(index)) continue;
    const start = index + match[0].length;
    if (bearer && match[0].length === 'Bearer'.length && !edges.has(start)) continue;
    if (start >= runEnd) {
      payload.lastIndex = start;
      const matched = payload.exec(value);
      if (!matched) continue;
      runEnd = payload.lastIndex;
      end = runEnd;
      while (end > start && !edges.has(end)
        && WORD_CHARACTER.test(value.charAt(end - 1)) === WORD_CHARACTER.test(value.charAt(end))) {
        end--;
      }
      if (bearer && end > start) while (end < runEnd && BEARER_FILLING.test(value.charAt(end))) end++;
    }
    if (end > start) yield { start: bearer ? start : index, end, prefixStart: index, payloadStart: start };
  }
}

/** Append a range in start order, coalescing overlap but keeping adjacent markers separate. */
export function appendRedaction<T extends RedactionRange>(ranges: T[], range: T): void {
  const previous = ranges.at(-1);
  if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
  else ranges.push(range);
}

function* bearerRanges(value: string): Iterable<CredentialRange> {
  for (const match of value.matchAll(BEARER_PATTERN)) {
    yield {
      start: match.index + match[1]!.length,
      end: match.index + match[0].length,
      prefixStart: match.index,
    };
  }
}

function* secretRanges(value: string): Iterable<CredentialRange> {
  for (const match of value.matchAll(SECRET_VALUE_PATTERN)) {
    yield {
      start: match.index,
      end: match.index + match[0].length,
      prefixStart: match.index,
      payloadStart: match.index + (match[1] ?? match[2])!.length,
    };
  }
}

/** Merge secret ranges before replacing so overlapping rules cannot hide one another. */
export function snapshotTextRedactions(
  value: string, formValueRanges: readonly RedactionRange[] = [], spanEdges?: ReadonlySet<number>,
  collector?: SnapshotCredentialCollector,
): RedactionRange[] {
  const hasCredentialPrefix = /(?:=|bearer|sk_|ghp_|xox)/i.test(value);
  if (!formValueRanges.length && !hasCredentialPrefix) return [];
  const sources: Iterable<CredentialRange>[] = [formValueRanges];
  if (hasCredentialPrefix) {
    sources.unshift(bearerRanges(value), assignmentRanges(value, true, collector?.limit), secretRanges(value));
  }
  if (hasCredentialPrefix && spanEdges?.size) {
    sources.push(
      credentialRangesAtSpanEdges(value, spanEdges, /Bearer\s*/gi, /[A-Za-z0-9._~+/=-]+/y, true),
      credentialRangesAtSpanEdges(value, spanEdges, /sk_(?:live|test)_|ghp_/g, /[A-Za-z0-9]+/y),
      credentialRangesAtSpanEdges(value, spanEdges, /xox[baprs]-/g, /[A-Za-z0-9-]+/y),
    );
  }
  const ranges = sources.map(source => source[Symbol.iterator]());
  const next = ranges.map(range => range.next().value as CredentialRange | undefined);
  const merged: RedactionRange[] = [];
  let bearer: { end: number; later?: SnapshotCredentialSpan } | undefined;
  while (true) {
    let index = -1;
    let earliest = Infinity;
    for (let candidate = 0; candidate < next.length; candidate++) {
      const range = next[candidate];
      if (range && range.start < earliest) {
        index = candidate;
        earliest = range.start;
      }
    }
    if (index < 0) break;
    const range = next[index]!;
    const { start, prefixStart, payloadStart = start } = range;
    const end = prefixStart === undefined
      ? range.end : Math.min(range.end, collector?.limit?.(prefixStart, payloadStart) ?? range.end);
    if (end > start) {
      appendRedaction(merged, { start, end });
      if (prefixStart !== undefined && collector?.ranges
        && (end - start !== REDACTED.length || !value.startsWith(REDACTED, start))) {
        // Source edits are merged, but a copy can repeat any one of the overlapping matches.
        const last = collector.ranges.at(-1);
        if (last?.start !== start || last.end !== end) {
          const span = { start, end, prefixStart };
          if (/^bearer\s*$/i.test(value.slice(prefixStart, start))) {
            // Only the first match keeps an end that several share. A later one ends at the next prefix.
            if (bearer?.end !== end) bearer = { end };
            else {
              if (bearer.later) bearer.later.end = prefixStart;
              bearer.later = span;
            }
          }
          collector.ranges.push(span);
        }
      }
    }
    next[index] = ranges[index]!.next().value;
  }
  return merged.filter(({ start, end }) => value.slice(start, end) !== REDACTED);
}

export function applyRedactions(value: string, ranges: Iterable<RedactionRange>): { value: string; redactionCount: number } {
  const chunks: string[] = [];
  let offset = 0;
  let redactionCount = 0;
  for (const { start, end } of ranges) {
    if (start === end || value.slice(start, end) === REDACTED) continue;
    if (start < offset) throw new Error('Redaction ranges overlap');
    chunks.push(value.slice(offset, start), REDACTED);
    offset = end;
    redactionCount += 1;
  }
  return { value: chunks.length ? chunks.join('') + value.slice(offset) : value, redactionCount };
}
