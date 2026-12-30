import { createProbefnError } from '../contracts/errors.js';
import type { JsonObject, JsonValue } from '../contracts/envelopes.js';

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /(authorization|cookie|set-cookie|token|secret|password|api[_-]?key|session)/i;
const PROBEFN_ID_KEYS = new Set(['sessionId', 'runId', 'checkpointId', 'sinkId', 'profileId']);
// The value ends at a word; padding and other filling characters after that word belong to it.
const BEARER_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]+\b)[~+/=-]*/gi;
const KNOWN_ASSIGNMENT_KEY = /KEY|TOKEN|SECRET|PASSWORD|COOKIE|SESSION/i;
const AUTHORIZATION_KEY = /AUTHORIZATION/i;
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

// A lookahead keeps the word after each prefix available to the next prefix, as in "Basic Basic".
const BEARER_WORD = /\bBearer\s+(?=[A-Za-z0-9._~+/=-]+\b)/gi;
const BASIC_WORD = /\bBasic\s+(?=([\w+/-]+={0,2}))/gi;
const REST_OF_WORD = /[^\s"'`]*/y;

/** Find each word after `Bearer`, and each word after `Basic` that starts with an encoded user name and password. */
function* credentialWordRanges(value: string): Iterable<RedactionRange> {
  const isPair = (word: string) => decodeBasicPair(word.replace(/-/g, '+').replace(/_/g, '/'))
    ?? decodeBasicPair(/^[\da-z+/]*={0,2}/i.exec(word)![0]);
  const matches = [...value.matchAll(BEARER_WORD), ...[...value.matchAll(BASIC_WORD)].filter(match => isPair(match[1]!))];
  for (const match of matches) {
    const start = match.index + match[0].length;
    REST_OF_WORD.lastIndex = start;
    let end = start + REST_OF_WORD.exec(value)![0].length;
    // A backslash before a quote belongs to the quote.
    if (/["'`]/.test(value.charAt(end))) while (value[end - 1] === '\\') end--;
    yield { start, end };
  }
}

const AUTHORIZATION_NAME = /authorization[\w-]*/gi;
const NAME_SEPARATOR = /\\*["'`]?\]?\s*(?:=>|:=|[:=])\s*/y;

/**
 * Find what follows a name with "authorization" and its `:` or `=`, up to the end of the line. The indented lines after
 * it belong to it, as does the next line when the rest of this one is empty. An open quote or bracket goes on up to the
 * line that closes it, or to the end of the text. So does a range of `others`, which are in order.
 */
function* authorizationRanges(value: string, others: readonly RedactionRange[]): Iterable<RedactionRange> {
  let last = 0;
  let other = 0;
  for (const { index, 0: name } of value.matchAll(AUTHORIZATION_NAME)) {
    if (index < last) continue;
    NAME_SEPARATOR.lastIndex = index + name.length;
    if (!NAME_SEPARATOR.test(value)) continue;
    const start = NAME_SEPARATOR.lastIndex;
    last = authorizationEnd(value, start);
    for (; other < others.length && others[other]!.start <= last; other++) {
      if (others[other]!.end > last) last = authorizationEnd(value, others[other]!.end);
    }
    if (last > start) yield { start, end: last };
  }
}

function authorizationEnd(value: string, start: number, wraps = false): number {
  const marks = /\\+|["'`[\]{}\n]/g;
  marks.lastIndex = start;
  let quote: { mark: string; escapes: number } | undefined;
  let brackets = 0;
  let escapes = 0;
  let escapesEnd = -1;
  for (let match = marks.exec(value); match; match = marks.exec(value)) {
    const mark = match[0];
    if (mark.startsWith('\\')) {
      escapes = mark.length;
      escapesEnd = marks.lastIndex;
    } else if (/["'`]/.test(mark)) {
      const count = escapesEnd === match.index ? escapes : 0;
      if (!quote) quote = { mark, escapes: count };
      // Each level of quoting doubles the backslashes, so an inner quote has more of them than the one it stands in.
      else if (mark === quote.mark && count % (2 * (quote.escapes + 1)) === quote.escapes) quote = undefined;
    } else if (mark === '\n') {
      if (!quote && !brackets && !wraps && !/[ \t]/.test(value.charAt(marks.lastIndex))) {
        return value[match.index - 1] === '\r' ? match.index - 1 : match.index;
      }
    } else if (!quote) brackets = /[[{]/.test(mark) ? brackets + 1 : Math.max(0, brackets - 1);
  }
  return value.length;
}

// A quote can be written as itself, typographically, or as an escape or entity in a string that holds code.
const OPENING_QUOTE = /\\*["'`]|[“‘]|&(?:quot|apos|#(?:3[49]|96|x2[27]|x60));/iy;

/** Where the text inside the quotes that open at `start` begins and, when they close before `bound`, ends. */
export function quotedText(text: string, start: number, bound = text.length): { start: number; end?: number; close?: number } | undefined {
  OPENING_QUOTE.lastIndex = start;
  const opening = OPENING_QUOTE.exec(text)?.[0];
  if (!opening || start + opening.length > bound) return undefined;
  const inner = start + opening.length;
  if (/^["'`]$/.test(opening)) {
    let end = inner;
    while (end < bound && text[end] !== opening) end += text[end] === '\\' ? 2 : 1;
    return end < bound ? { start: inner, end, close: end + 1 } : { start: inner };
  }
  const closing = opening === '“' ? '”' : opening === '‘' ? '’' : opening;
  const body = text.slice(inner, bound);
  let end = body.indexOf(closing);
  // A longer run of backslashes writes a quote inside the value.
  while (end > 0 && closing[0] === '\\' && body[end - 1] === '\\') end = body.indexOf(closing, end + 1);
  return end < 0 ? { start: inner } : { start: inner, end: inner + end, close: inner + end + closing.length };
}

/** `quotedText` for many positions of one text, which looks for each closing typographic quote only once. */
export function quotedTextReader(text: string) {
  // The last search for the quote that closes each opening one: nothing closes it from `start` up to `end`.
  const searched = new Map<string, { start: number; end: number; closed: boolean }>();
  return (start: number, bound: number): ReturnType<typeof quotedText> => {
    const quote = text.charAt(start);
    const known = searched.get(quote);
    if (known && start >= known.start && start < Math.min(bound, known.end)) {
      if (bound <= known.end) return { start: start + 1 };
      if (known.closed) return { start: start + 1, end: known.end, close: known.end + 1 };
    }
    const quoted = quotedText(text, start, bound);
    if (quoted && /[“‘]/.test(quote)) searched.set(quote, { start, end: quoted.end ?? bound, closed: quoted.end !== undefined });
    return quoted;
  };
}

// In a page the name can also stand in typographic quotes, or in quotes that are written as entities.
const SHOWN_SEPARATOR = /(?:\\*["'`“”‘’]?|&(?:quot|apos|#(?:3[49]|96|x2[27]|x60));)\]?\s*(?:=>|:=|[:=])\s*/iy;

/**
 * Each name with "authorization" that has a `:` or `=`, and where its value starts. Of names without a gap, the last one
 * counts. A name is `quoted` when a quote closes right after it.
 */
export function* authorizationValueStarts(value: string): Iterable<{ index: number; start: number; quoted: boolean }> {
  for (const { index, 0: name } of value.matchAll(AUTHORIZATION_NAME)) {
    SHOWN_SEPARATOR.lastIndex = index + name.length;
    if (!SHOWN_SEPARATOR.test(value)) continue;
    const start = SHOWN_SEPARATOR.lastIndex;
    yield {
      index: index + name.toLowerCase().lastIndexOf('authorization'), start,
      quoted: /^(?:\\*["'`“”‘’]|&)/.test(value.slice(index + name.length, start)),
    };
  }
}

/** Finds the next `text` at or after a position, or the end of the value. */
function nextText(value: string, text: string) {
  let found: number[] | undefined;
  return (position: number) => {
    if (!found) {
      found = [];
      for (let index = value.indexOf(text); index >= 0; index = value.indexOf(text, index + text.length)) found.push(index);
    }
    let low = 0;
    for (let high = found.length; low < high;) {
      const middle = (low + high) >> 1;
      if (found[middle]! < position) low = middle + 1;
      else high = middle;
    }
    return found[low] ?? value.length;
  };
}

// What joins the text before it to the text after it.
const JOIN = String.raw`[+.%~]|\|\||\?\?|<<|&(?!&)(?=\s)`;
// Two strings that follow each other are also joined. Letters right before a quote belong to the string.
const JOINED_TEXT = String.raw`${JOIN}|\\*["'${'`'}]|[“‘]|[A-Za-z$@]{1,3}(?=["'${'`'}])`;
const ESCAPED_BREAK = /\\(?:\r?\n|\\*[nrt])/y;

/** Reads what stands between the strings of a joined value. */
function joinedTextReader(value: string) {
  const joins = new RegExp(JOINED_TEXT, 'y');
  const text = /\S/g;
  const commentEnd = nextText(value, '*/');
  const lineEnd = nextText(value, '\n');
  const skipped = new Map<number, number>();
  /** Where the text goes on after blanks, comments and continued lines. */
  const skip = (position: number): number => {
    const passed: number[] = [];
    let next = position;
    while (true) {
      text.lastIndex = next;
      next = text.exec(value)?.index ?? value.length;
      const known = skipped.get(next);
      if (known !== undefined) {
        next = known;
        break;
      }
      ESCAPED_BREAK.lastIndex = next;
      let end = next;
      if (value.startsWith('/*', next)) end = Math.min(commentEnd(next + 2) + 2, value.length);
      else if (value.startsWith('//', next) || value[next] === '#') end = lineEnd(next);
      else if (ESCAPED_BREAK.test(value)) end = ESCAPED_BREAK.lastIndex;
      if (end === next) break;
      passed.push(next);
      next = end;
    }
    for (const start of passed) skipped.set(start, next);
    return next;
  };
  /** Where text goes on that is joined to the string before a position. */
  const joinedAt = (position: number): number | undefined => {
    joins.lastIndex = skip(position);
    const next = joins.lastIndex;
    return joins.test(value) ? next : undefined;
  };
  return { skip, joinedAt };
}

const AFTER_NAME = new RegExp(String.raw`[\s,]*(?:(${JOIN})\s*)?`, 'y');
const STRING_START = /\\*["'`]|[“‘]/y;
const COMMENT = /\/[/*]|#/;
// A line that goes on in the next one, also with a comment at its end.
const CONTINUED_LINE = /(?:[+.%|?(\\~&]|<<)(?:\s+_)?\s*(?:(?:\/\/|\/\*|#)[^\n]*)?$/;

/** Whether the end of a line joins the text after the `gap` that follows it. After a full stop or a question mark, an empty line ends the text. */
const continuesAfter = (line: string, gap: string) => CONTINUED_LINE.test(line)
  && !(/[.?]\s*$/.test(line) && !gap.trim() && gap.indexOf('\n') !== gap.lastIndexOf('\n'));

const NAME_CLOSING = /(?:\\*["'`]|[“”‘’]|&(?:quot|apos|#(?:3[49]|96|x2[27]|x60));)?/iy;

/** The text of an authorization value without the comments, operators and quotes before its first string. */
export function firstOperand(value: string): string {
  if (/^\w/.test(value)) return value;
  const { skip } = joinedTextReader(value);
  const read = (pattern: RegExp, position: number) => {
    pattern.lastIndex = position;
    pattern.test(value);
    return pattern.lastIndex;
  };
  // The first quote can be the one that closes around the name.
  let start = skip(read(NAME_CLOSING, skip(0)));
  start = skip(read(AFTER_NAME, start));
  return value.slice(read(NAME_CLOSING, start));
}
// A quote that opens or closes a value inside the text does not end it.
const closesText = (value: string, end: number, close: number) => value[end - 1] !== '=' && !/[\w"'`]/.test(value.charAt(close));

/**
 * Find the whole value of each name with "authorization" and its `:` or `=` in the text of a snapshot. It goes on as in
 * `authorizationRanges`, but ends with the quotes around it or around its header, and with the line that the page shows.
 * `assigned` holds what the assignment rules mask, in order.
 */
function* authorizationValueRanges(
  value: string, assigned: readonly RedactionRange[], { limit, line }: Pick<SnapshotCredentialCollector, 'limit' | 'line'> = {},
): Iterable<CredentialRange> {
  let last = 0;
  let next = 0;
  let crossing = 0;
  let covering = 0;
  let covered = 0;
  let wordEnd = 0;
  const unclosed = new Map<string, number>();
  const quoted = assigned.filter(({ start, end }) => /["']/.test(value.charAt(end)) && value[start - 1] === value[end]);
  const { skip, joinedAt } = joinedTextReader(value);
  const ends = (text: ReturnType<typeof quotedText>, start: number): text is { start: number; end: number; close: number } => {
    if (text?.end === undefined || text.end <= start || !closesText(value, text.end, text.close!) || joinedAt(text.close!) !== undefined) return false;
    // A mask that takes in the closing quote leaves none for another pass.
    while (crossing < assigned.length && assigned[crossing]!.end <= text.end) crossing++;
    return crossing === assigned.length || assigned[crossing]!.start >= text.end;
  };
  const quotedAt = quotedTextReader(value);
  for (const { index, start: found, quoted: quotedName } of authorizationValueStarts(value)) {
    if (index < last) continue;
    let opening = index;
    while (opening > last && /[\w-]/.test(value[opening - 1]!)) opening--;
    const nameStart = opening;
    if (opening > last && /["'`]/.test(value[opening - 1]!)) opening--;
    while (opening < nameStart && opening > last && value[opening - 1] === '\\') opening--;
    const mark = value.slice(opening, nameStart);
    // The mask starts at `start`, and the first string of the value at `operand`.
    let start = found;
    let operand = found;
    if (mark && !quotedName && value.startsWith(mark, start)) {
      // The quotes hold only the name. Its value follows them.
      const after = start + mark.length;
      const next = skip(after);
      AFTER_NAME.lastIndex = joinedAt(after) ?? (value.startsWith(REDACTED, next) ? next : after);
      const joined = AFTER_NAME.exec(value)?.[1];
      operand = joined ? skip(AFTER_NAME.lastIndex) : AFTER_NAME.lastIndex;
      // A comment can hold a value too.
      start = COMMENT.test(value.slice(after, operand)) ? after + value.slice(after, operand).search(/\S/) : operand;
    } else {
      STRING_START.lastIndex = skip(start);
      if (STRING_START.lastIndex > start && STRING_START.test(value)) operand = skip(start);
    }
    if (start >= value.length) return;
    const shown = line ? line(index, start) : { end: value.length, node: { start: 0, end: value.length }, wraps: false };
    if (!shown) continue;
    let bound = shown.end;
    while (next < quoted.length && quoted[next]!.end <= index) next++;
    if (next < quoted.length && quoted[next]!.start <= index) bound = Math.min(bound, quoted[next]!.end);
    if (bound <= start) continue;

    let range = { start, end: bound };
    const header = mark && opening >= shown.node.start && unclosed.get(mark) !== bound ? quotedText(value, opening, bound) : undefined;
    if (header && header.end === undefined) unclosed.set(mark, bound);
    const own = operand < bound ? quotedAt(operand, bound) : undefined;
    if (ends(header, start) && header.close <= shown.node.end) range.end = header.end;
    else if (operand === start && ends(own, start) && own.close <= shown.node.end) range = { start: own.start, end: own.end };
    else {
      // The quotes in the value are counted from the one that opens its header.
      const from = header?.end === undefined ? start : opening;
      range.end = from + authorizationEnd(value.slice(from, bound), 0, shown.wraps);
      if (range.end <= start) range.end = start + authorizationEnd(value.slice(start, bound), 0, shown.wraps);
      if (range.end <= operand && operand < bound) range.end = operand + authorizationEnd(value.slice(operand, bound), 0, shown.wraps);
      // Strings that are joined over lines are one value.
      while (range.end < bound) {
        const line = value.slice(Math.max(start, value.lastIndexOf('\n', range.end - 1) + 1), range.end);
        if (own?.end === undefined && start === found && !/["'`]/.test(line)) break;
        const following = skip(range.end);
        const next = joinedAt(range.end) ?? (continuesAfter(line, value.slice(range.end, following)) ? following : undefined);
        if (next === undefined || next >= bound) break;
        range.end = next + authorizationEnd(value.slice(next, bound), 0);
        if (range.end === next) range.end++;
      }
    }
    last = range.end;
    range.end = range.start + value.slice(range.start, range.end).trimEnd().length;
    if (range.end <= range.start) continue;
    let maskEnd = range.end;
    for (; covering < assigned.length && assigned[covering]!.start <= range.start; covering++) covered = Math.max(covered, assigned[covering]!.end);
    if ((range.start === start && value[start - 1] === '=') || (covered > range.start && covered < range.end)) {
      // Another pass reads the assignment around the mask up to the next blank, also over an element.
      if (wordEnd < maskEnd) for (wordEnd = maskEnd; wordEnd < value.length && !/\s/.test(value[wordEnd]!);) wordEnd++;
      maskEnd = Math.max(maskEnd, Math.min(wordEnd, limit?.(index, range.start) ?? value.length));
    }
    covered = Math.max(covered, maskEnd);
    yield { ...range, prefixStart: index, header: true, maskEnd };
  }
}

/** Mask the credentials of known forms only: bearer tokens, assignments to a sensitive name, and known key prefixes. */
export function redactKnownCredentials(value: string): string {
  const bearer = value.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  const assignments = applyRedactions(bearer, assignmentRanges(bearer, true, undefined, KNOWN_ASSIGNMENT_KEY)).value;
  return assignments.replace(SECRET_VALUE_PATTERN, REDACTED);
}

/** The same ranges as `redactKnownCredentials` masks, one list for each rule. */
function knownCredentialRanges(value: string): RedactionRange[] {
  let text = value;
  const read = (rule: (text: string) => Iterable<RedactionRange>) => {
    const ranges = [...rule(text)];
    // Each rule reads the text that the one before has masked. A filler of equal length keeps the positions.
    text = replaceRanges(text, ranges, ({ start, end }) => '*'.repeat(end - start));
    return ranges;
  };
  return [read(bearerRanges), read(masked => assignmentRanges(masked, true, undefined, KNOWN_ASSIGNMENT_KEY)), read(secretRanges)].flat();
}

function mergeRanges(ranges: RedactionRange[]): RedactionRange[] {
  const merged: RedactionRange[] = [];
  for (const { start, end } of ranges.sort((left, right) => left.start - right.start)) {
    const previous = merged.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

function redactString(input: string): string {
  const value = input.replace(BEARER_WORD, 'Bearer ');
  const known = knownCredentialRanges(value);
  const withQuotes = ({ start, end }: RedactionRange) => (
    /^["']$/.test(value.charAt(start - 1)) && value[start - 1] === value[end] ? { start: start - 1, end: end + 1 } : { start, end });
  const lines = authorizationRanges(value, mergeRanges(known.map(withQuotes)));
  const merged = mergeRanges([...known, ...credentialWordRanges(value), ...lines]);
  const ends = new Map(merged.map(({ start, end }) => [start, end]));
  // A mask that goes past one quote of a quoted value takes both in, so that a second pass reads the same text.
  const quoted = known.filter(({ start, end }) => ends.get(start) !== end).map(withQuotes);
  return applyRedactions(value, mergeRanges([...merged, ...quoted])).value;
}

export interface RedactionRange {
  start: number;
  end: number;
}

interface CredentialRange extends RedactionRange {
  prefixStart?: number;
  payloadStart?: number;
  /** Where a token ends without the characters that fill it up. */
  wordEnd?: number;
  header?: boolean;
  /** Where the mask ends when it goes on after the value. */
  maskEnd?: number;
}

export interface SnapshotCredentialSpan extends RedactionRange {
  prefixStart: number;
  /** The whole value of an authorization header. */
  header?: boolean;
}

export interface ShownLine {
  end: number;
  /** The text node in which the value starts. Quotes in other nodes do not end the value. */
  node: RedactionRange;
  /** Whether a line break is shown as a blank. */
  wraps: boolean;
}

interface SnapshotCredentialCollector {
  limit?(prefixStart: number, payloadStart: number): number;
  /** The line that shows an authorization value, or undefined when no value follows. */
  line?(prefixStart: number, payloadStart: number): ShownLine | undefined;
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
  value: string, preserveQuotes = false, limit?: SnapshotCredentialCollector['limit'], names = SENSITIVE_ASSIGNMENT_KEY,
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
      || !names.test(key[0])) continue;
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
  let wordEnd = 0;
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
      wordEnd = end;
      if (bearer && end > start) while (end < runEnd && BEARER_FILLING.test(value.charAt(end))) end++;
    }
    if (end > start) yield { start: bearer ? start : index, end, wordEnd, prefixStart: index, payloadStart: start };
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
    const start = match.index + match[1]!.length;
    yield {
      start,
      end: match.index + match[0].length,
      wordEnd: start + match[2]!.length,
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

/** Identifies a credential by its place in the text. */
export const spanKey = ({ prefixStart, start, end, header }: SnapshotCredentialSpan) => `${prefixStart} ${start} ${end}${header ? ' header' : ''}`;

/** Collects the credentials of a text, which are added in the order in which they start. */
function credentialSpans(value: string) {
  const spans: SnapshotCredentialSpan[] = [];
  let bearer: { end: number; later?: SnapshotCredentialSpan } | undefined;
  const add = (span: SnapshotCredentialSpan) => {
    const { start, end, prefixStart } = span;
    if (end <= start || (end - start === REDACTED.length && value.startsWith(REDACTED, start))) return;
    // Source edits are merged, but a copy can repeat any one of the overlapping matches.
    const last = spans.at(-1);
    if (last?.start === start && last.end === end && (span.header || !last.header)) return;
    if (/^bearer\s*$/i.test(value.slice(prefixStart, start))) {
      // Only the first match keeps an end that several share. A later one ends at the next prefix.
      if (bearer?.end !== end) bearer = { end };
      else {
        if (bearer.later) bearer.later.end = prefixStart;
        bearer.later = span;
      }
    }
    spans.push(span);
  };
  return { spans, add };
}

/** Merge secret ranges before replacing so overlapping rules cannot hide one another. */
export function snapshotTextRedactions(
  value: string, formValueRanges: readonly RedactionRange[] = [], spanEdges?: ReadonlySet<number>,
  collector?: SnapshotCredentialCollector,
): RedactionRange[] {
  const hasCredentialPrefix = /(?:=|bearer|sk_|ghp_|xox|authorization)/i.test(value);
  if (!formValueRanges.length && !hasCredentialPrefix) return [];
  const sources: Iterable<CredentialRange>[] = [formValueRanges];
  const assignments = hasCredentialPrefix ? [...assignmentRanges(value, true, collector?.limit, KNOWN_ASSIGNMENT_KEY)] : [];
  if (hasCredentialPrefix) {
    sources.unshift(bearerRanges(value), assignments, secretRanges(value));
  }
  if (hasCredentialPrefix && spanEdges?.size) {
    sources.push(
      credentialRangesAtSpanEdges(value, spanEdges, /Bearer\s*/gi, /[A-Za-z0-9._~+/=-]+/y, true),
      credentialRangesAtSpanEdges(value, spanEdges, /sk_(?:live|test)_|ghp_/g, /[A-Za-z0-9]+/y),
      credentialRangesAtSpanEdges(value, spanEdges, /xox[baprs]-/g, /[A-Za-z0-9-]+/y),
    );
  }
  // Last, so that a known form that starts at the same place is recorded first.
  if (hasCredentialPrefix) {
    const authorizations = [...assignmentRanges(value, true, collector?.limit, AUTHORIZATION_KEY)];
    const assigned = [...assignments, ...authorizations].sort((left, right) => left.start - right.start);
    sources.push(authorizations, authorizationValueRanges(value, assigned, collector));
  }
  const ranges = sources.map(source => source[Symbol.iterator]());
  const next = ranges.map(range => range.next().value as CredentialRange | undefined);
  const merged: RedactionRange[] = [];
  // A copy can leave out the characters that fill up a token, so its span is collected with and without them.
  const words = credentialSpans(value);
  const filled = credentialSpans(value);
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
    const { start, prefixStart, payloadStart = start, wordEnd = range.end } = range;
    const end = prefixStart === undefined || range.header
      ? range.end : Math.min(range.end, collector?.limit?.(prefixStart, payloadStart) ?? range.end);
    if (end > start) {
      appendRedaction(merged, { start, end: range.maskEnd ?? end });
      if (prefixStart !== undefined && collector?.ranges) {
        const header = range.header && { header: true };
        words.add({ start, end: Math.min(wordEnd, end), prefixStart, ...header });
        filled.add({ start, end, prefixStart, ...header });
      }
    }
    next[index] = ranges[index]!.next().value;
  }
  if (collector?.ranges) {
    const collected = new Set(words.spans.map(spanKey));
    const spans = [...words.spans, ...filled.spans.filter(span => !collected.has(spanKey(span)))];
    for (const span of spans.sort((left, right) => left.start - right.start)) collector.ranges.push(span);
  }
  return merged.filter(({ start, end }) => value.slice(start, end) !== REDACTED);
}

export function applyRedactions(value: string, ranges: Iterable<RedactionRange>): { value: string; redactionCount: number } {
  let redactionCount = 0;
  const masked = replaceRanges(value, ranges, () => { redactionCount++; return REDACTED; });
  return { value: masked, redactionCount };
}

function replaceRanges(value: string, ranges: Iterable<RedactionRange>, replacement: (range: RedactionRange) => string): string {
  const chunks: string[] = [];
  let offset = 0;
  for (const range of ranges) {
    const { start, end } = range;
    if (start === end || value.slice(start, end) === REDACTED) continue;
    if (start < offset) throw new Error('Redaction ranges overlap');
    chunks.push(value.slice(offset, start), replacement(range));
    offset = end;
  }
  return chunks.length ? chunks.join('') + value.slice(offset) : value;
}
