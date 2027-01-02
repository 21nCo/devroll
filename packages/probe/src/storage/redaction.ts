import { createProbefnError } from '../contracts/errors.js';
import type { JsonObject, JsonValue } from '../contracts/envelopes.js';
import { looksLikeValue, type ScriptText } from './script-text.js';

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
// What a name can go on with: `.value`, `[0]`, `["value"]` or `?.[0]`.
const NAME_PART = String.raw`(?:\??\.[\w$-]+|(?:\?\.)?\[[^[\]\n:=]{0,64}\])`;

export interface RedactionResult<TValue> {
  value: TValue;
  redactionCount: number;
  redactedPaths: string[];
}

export function isSensitiveDataKey(key: string, keepProbefnIds = true): boolean {
  return !(keepProbefnIds && PROBEFN_ID_KEYS.has(key)) && (SENSITIVE_KEY_PATTERN.test(key) || isLoginValueName(key));
}

// A name with its closing quote or bracket, and the separator after it.
const LABEL_SEPARATOR = new RegExp(String.raw`(?<![\w-])([\w-]+)(\\*["'\x60”’]?(?:\s*\])?${NAME_PART}{0,8})\s*[:=]+>?\s*`, 'g');

/**
 * Mask a label that goes into a sentence. A separator after a sensitive name is left out, because the rules would read
 * the rest of the sentence as its value.
 */
export function redactLabel(label: string): string {
  const { value } = redactSensitiveData(label);
  return value.replace(LABEL_SEPARATOR, (match, name: string, closing: string) => (
    `${name}${closing}`.match(/[\w-]+/g)!.some(isSensitiveAttributeName) ? `${name}${closing} ` : match)).trimEnd();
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
  // Whole groups of four characters, or a last group of two or three without the characters that fill it up.
  const rest = payload.length % 4;
  if (rest !== 0 && (rest === 1 || payload.endsWith('='))) return undefined;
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

/**
 * Find each word after `Bearer`, and each word after `Basic` that starts with an encoded user name and password.
 * `pairs` keeps what is known about a word, for the next text with the same words.
 */
function* credentialWordRanges(value: string, pairs: Map<string, boolean>): Iterable<RedactionRange> {
  const startsWithPair = (word: string): boolean => {
    if (!/[-_]/.test(word)) return decodeBasicPair(word) !== undefined;
    return (decodeBasicPair(word.replace(/-/g, '+').replace(/_/g, '/')) ?? decodeBasicPair(/^[\da-z+/]*/i.exec(word)![0])) !== undefined;
  };
  const isPair = (word: string): boolean => {
    let pair = pairs.get(word);
    if (pair === undefined) pairs.set(word, pair = startsWithPair(word));
    return pair;
  };
  const wordAfter = (match: RegExpExecArray): RedactionRange => {
    const start = match.index + match[0].length;
    REST_OF_WORD.lastIndex = start;
    let end = start + REST_OF_WORD.exec(value)![0].length;
    // A backslash before a quote belongs to the quote.
    if (/["'`]/.test(value.charAt(end))) while (value[end - 1] === '\\') end--;
    return { start, end };
  };
  for (const match of value.matchAll(BEARER_WORD)) yield wordAfter(match);
  for (const match of value.matchAll(BASIC_WORD)) if (isPair(match[1]!)) yield wordAfter(match);
}

const AUTHORIZATION_NAME = /authorization[\w-]*/gi;
const PLAIN_NAME = { names: AUTHORIZATION_NAME, separator: /\\*["'`]?\]?\s*(?:=>|:=|[:=])\s*/y };
const WHOLE_NAME = {
  names: new RegExp(`${AUTHORIZATION_NAME.source}${NAME_PART}*`, 'gi'),
  separator: new RegExp(String.raw`\\*["'\x60]?(?:\s*\])?${NAME_PART}{0,8}\s*(?:=>|:=|[:=])\s*`, 'y'),
};
// In `src/authorization.ts:12:5` the colon follows the name of a file.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kt|php|cs|swift|s?css|html?)$/i;

/**
 * Find what follows a name with "authorization" and its `:` or `=`, up to the end of the line. The indented lines after
 * it belong to it, as does the next line when the rest of this one is empty. An open quote or bracket goes on up to the
 * line that closes it, or to the end of the text. So does a range of `others`, which are in order, and the value of
 * another such name in the masked text.
 */
function* authorizationRanges(value: string, others: readonly RedactionRange[], { names, separator }: typeof PLAIN_NAME): Iterable<RedactionRange> {
  let range: RedactionRange | undefined;
  let other = 0;
  for (const { index, 0: name } of value.matchAll(names)) {
    if (value[index + name.length] === ':' && SOURCE_FILE.test(name.slice(-8))) continue;
    separator.lastIndex = index + name.length;
    if (!separator.test(value)) continue;
    const start = separator.lastIndex;
    if (range && index < range.end) {
      // A name at the end of a masked line can have its value on the next one.
      if (start <= range.end) continue;
    } else {
      if (range && range.end > range.start) yield range;
      range = { start, end: start };
    }
    range.end = authorizationEnd(value, start);
    for (; other < others.length && others[other]!.start <= range.end; other++) {
      if (others[other]!.end > range.end) range.end = authorizationEnd(value, others[other]!.end);
    }
  }
  if (range && range.end > range.start) yield range;
}

function authorizationEnd(value: string, start: number, anyCloses = false): number {
  const marks = /\\+|["'`[\]{}\n]/g;
  marks.lastIndex = start;
  let quote: { mark: string; escapes: number } | undefined;
  // The bracket that closes each open one. Any other closing bracket is part of the value, unless `anyCloses`.
  const closing: string[] = [];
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
      if (!quote && !closing.length && !/[ \t]/.test(value.charAt(marks.lastIndex))) {
        return value[match.index - 1] === '\r' ? match.index - 1 : match.index;
      }
    } else if (!quote) {
      if (mark === '[' || mark === '{') closing.push(mark === '[' ? ']' : '}');
      else if (anyCloses || mark === closing.at(-1)) closing.pop();
    }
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

const ESCAPED_QUOTE = /\\+["'`]/y;

/** `quotedText` for many positions of one text, which looks for each closing typographic or escaped quote only once. */
export function quotedTextReader(text: string) {
  // Where each escaped quote stands, by its text with the backslashes.
  let escaped: Map<string, number[]> | undefined;
  // The last search for the quote that closes each opening one: nothing closes it from `start` up to `end`.
  const searched = new Map<string, { start: number; end: number; closed: boolean }>();
  return (start: number, bound: number): ReturnType<typeof quotedText> => {
    const quote = text.charAt(start);
    ESCAPED_QUOTE.lastIndex = start;
    const opening = quote === '\\' && ESCAPED_QUOTE.exec(text)?.[0];
    if (opening && start + opening.length <= bound) {
      if (!escaped) {
        escaped = new Map();
        for (const { 0: found, index } of text.matchAll(/(?<!\\)\\+["'`]/g)) escaped.set(found, escaped.get(found) ?? []).get(found)!.push(index);
      }
      const inner = start + opening.length;
      const places = escaped.get(opening) ?? [];
      let low = 0;
      for (let high = places.length; low < high;) {
        const middle = (low + high) >> 1;
        if (places[middle]! < inner) low = middle + 1;
        else high = middle;
      }
      const end = places[low] ?? bound;
      return end + opening.length > bound ? { start: inner } : { start: inner, end, close: end + opening.length };
    }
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
const SHOWN_SEPARATOR = /(?:\\*["'`“”‘’]?|&(?:quot|apos|#(?:3[49]|96|x2[27]|x60));)\]?\s*(?:=>|(?:[:+.]|\|\||&&|\?\?)?=|:)\s*/iy;

// A name that goes on with what it describes, such as `authorization_endpoint` or `authorizationStatus`, is not the header.
const DESCRIBING_NAME = /(?:_|authorization)(?:endpoints?|ur[il]s?|servers?|metadata|status|pending|supported|required|enabled|types?|modes?|scopes?|grants?|policy|policies|schema|name)$/;
const LONGEST_ENDING = 32;
const describes = (name: string) => name.length > 'authorization'.length && DESCRIBING_NAME.test(wordsOfName(name.slice(-LONGEST_ENDING)));

// `case 'authorization_code':` is a label, with statements behind it.
const QUOTED_LABEL = /\bcase\s{0,8}["'`][\w-]*$/;

/** Where the first name with "authorization" stands that can be the header, or -1. */
export function authorizationNameIndex(text: string): number {
  for (const { index, 0: name } of text.matchAll(AUTHORIZATION_NAME)) if (!describes(name)) return index;
  return -1;
}

/**
 * Each name with "authorization" that has a `:` or `=`, and where its value starts. Of names without a gap, the last one
 * counts. A name is `quoted` when a quote closes right after it.
 */
export function* authorizationValueStarts(value: string): Iterable<{ index: number; start: number; quoted: boolean }> {
  for (const { index, 0: name } of value.matchAll(AUTHORIZATION_NAME)) {
    SHOWN_SEPARATOR.lastIndex = index + name.length;
    if (!SHOWN_SEPARATOR.test(value) || describes(name)) continue;
    const start = SHOWN_SEPARATOR.lastIndex;
    const quoted = /^(?:\\*["'`“”‘’]|&)/.test(value.slice(index + name.length, start));
    if (quoted && value.slice(index + name.length, start).trimEnd().endsWith(':') && QUOTED_LABEL.test(value.slice(Math.max(0, index - 64), index))) continue;
    yield {
      index: index + name.toLowerCase().lastIndexOf('authorization'), start,
      quoted,
    };
  }
}

// What can follow a string that is a whole value: a closing bracket, a separator, an option or address of a command, or the next name.
const AFTER_STRING = /[,;]|(?<=\s)(?:--?\w|https?:)|[\w-]{1,64}["'`]?\]?\s{0,3}[:=](?!=)/y;
// A scheme without a credential. With digits, only the names of known methods count.
const SCHEME_ALONE = /^(?:[A-Za-z]+(?:-[A-Za-z]+)*|(?=[\w-]*(?:AWS4|HMAC|SHA-?\d|OAuth))[\w-]+)(?:\\[nrt])*$/i;
// The names of schemes, which a page can also show without a credential.
export const KNOWN_SCHEME = new RegExp(`^(?:${[
  '(?:klaviyo-)?api-?key|aws|basic|bearer|bot|concealed|digest|dpop|geniekey|gnap|googlelogin|hawk|hoba|jwt|kerberos|mac|msauth(?:\\d\\.\\d)?|mutual|negotiate|ntlm|oauth\\d?',
  'privatetoken|sapisidhash|sharedaccesssignature|sharedkey(?:lite)?|signature|splunk|ssws|token|vapid|wsse|x509|zoho-oauthtoken|(?:[a-z\\d]{2,5}-)?(?:hmac-)?sha-?\\d{1,3}',
].join('|')})$`, 'i');
// The end of an object that ends the text, and what stands before the name of its next property in quotes.
const OBJECT_END = /^\s*\}{1,8}[;)\]]{0,8}\s{0,8}$/;
const BEFORE_PROPERTY = /\s{0,64},\s{0,64}(?=\\*["'])/y;
const PROPERTY_COLON = /\s{0,64}:/y;
// The name of the next header. After a scheme, a name with "=" is a parameter, and one with ":" before a word a user.
const NEXT_HEADER = /[\w-]{1,64}["'`]?\]?\s{0,3}:\s/y;
// A next line of one word, which can be the rest of a long token.
const WRAPPED = /^\r?\n[\w+/][^\s:=]*=*[^\S\n]*(?:\n|$)/;
// A string that more text follows: it is only a scheme, or ends with a blank, a separator or a name for the next string.
const UNFINISHED_STRING = /(?:[\s:]|[\s,;]\w[a-z_-]*=|=\\*["'`])(?:\\[nrt])*$/;
const PLACEHOLDER = /%[-+\d$.]*[a-z@]|\{\d*\}/i;
const COMMENT = /\/[/*]|#/;
// The last character of a value and the first one of the line after it, when that line starts something else.
const LINE_ENDS = /[\w=;"')\]}>][\w{}[\])-]|,[)\]}]/;
// The end of a statement or block before an empty line.
const PARAGRAPH_END = /[;)\]}](?=[^\S\n]*\n[^\S\n]*\n\s*[\w{}[\])-])/;
/** How much of a value in code is searched for strings that the page can repeat. */
const COPIED_LENGTH = 1_000;

/**
 * Find the whole value of each name with "authorization" and its `:` or `=` in the text of a snapshot. A value that is
 * one closed string ends with its quotes, or with those around its header. A value without quotes
 * ends as in `authorizationRanges`. Both end there only when the text after them clearly starts something else. All other
 * values are masked up to an empty line after a statement, or to the end of the text that the page shows in one piece.
 * `assigned` holds what the assignment rules mask, in order.
 */
function* authorizationValueRanges(
  value: string, assigned: readonly RedactionRange[], { limit, line }: Pick<SnapshotCredentialCollector, 'limit' | 'line'> = {},
): Iterable<CredentialRange> {
  let last = 0;
  let crossing = 0;
  let covering = 0;
  let covered = 0;
  let wordEnd = 0;
  const next = (pattern: RegExp, position: number) => {
    pattern.lastIndex = position;
    return pattern.exec(value)?.index ?? value.length;
  };
  /** Whether an object ends at this place, or goes on with its next property. */
  const propertyEnds = (position: number) => {
    if (OBJECT_END.test(value.slice(position, position + 128))) return true;
    BEFORE_PROPERTY.lastIndex = position;
    if (!BEFORE_PROPERTY.test(value)) return false;
    const name = quotedText(value, BEFORE_PROPERTY.lastIndex, Math.min(value.length, BEFORE_PROPERTY.lastIndex + 256));
    if (name?.close === undefined || value.slice(name.start, name.end).includes('\n')) return false;
    PROPERTY_COLON.lastIndex = name.close;
    return PROPERTY_COLON.test(value);
  };
  /** Whether the text in quotes is a whole value. */
  const complete = (text: ReturnType<typeof quotedText>, start: number, bound: number, property: boolean): text is { start: number; end: number; close: number } => {
    if (text?.end === undefined || text.end < start) return false;
    const string = value.slice(Math.max(start, text.start), text.end);
    // A quote inside `${}` can be the first one of another string.
    const alone = SCHEME_ALONE.test(string.slice(-64)) && !(property && !KNOWN_SCHEME.test(string) && propertyEnds(text.close!));
    if (alone || UNFINISHED_STRING.test(string.slice(-64)) || PLACEHOLDER.test(string) || string.lastIndexOf('${') > string.lastIndexOf('}')) return false;
    // A mask that takes in the closing quote leaves none for another pass.
    while (crossing < assigned.length && assigned[crossing]!.end <= text.end) crossing++;
    if (crossing < assigned.length && assigned[crossing]!.start < text.end) return false;
    AFTER_STRING.lastIndex = next(/[^\s\\)\]}]/g, text.close!);
    return AFTER_STRING.lastIndex >= bound || (!/\w/.test(value.charAt(text.close!)) && AFTER_STRING.test(value));
  };
  for (const { index, start, quoted } of authorizationValueStarts(value)) {
    if (index < last) continue;
    if (start >= value.length) return;
    const shown = line ? line(index, start) : { end: value.length, node: { start: 0, end: value.length }, wraps: false };
    if (!shown || shown.end <= start) continue;
    const bound = shown.end;
    let opening = index;
    while (opening > last && /[\w-]/.test(value[opening - 1]!)) opening--;
    const nameStart = opening;
    if (opening > last && /["'`]/.test(value[opening - 1]!)) opening--;
    while (opening < nameStart && opening > last && value[opening - 1] === '\\') opening--;
    // The quotes around the header, or those around the value.
    const inHeader = opening < nameStart && !quoted;
    const string = quotedText(value, inHeader ? opening : start, Math.min(bound, shown.node.end));

    const range = { start, end: bound };
    let maskEnd = bound;
    if ((!inHeader || opening >= shown.node.start && string?.end !== start) && complete(string, start, bound, quoted && opening < nameStart && /[{,]\s*$/.test(value.slice(Math.max(0, opening - 64), opening)))) {
      if (!inHeader) range.start = string.start;
      range.end = maskEnd = string.end;
    } else {
      let copied = shown.wraps && !string ? bound : start + COPIED_LENGTH;
      if (!shown.wraps) {
        const end = string ? string.close ?? bound : start + authorizationEnd(value.slice(start, bound), 0, true);
        const lines = value.slice(start, end).trimEnd();
        const line = lines.slice(lines.lastIndexOf('\n') + 1);
        const following = AFTER_STRING.lastIndex = NEXT_HEADER.lastIndex = next(/\S/g, end);
        // After a word, such as a scheme or an operator, the value can go on in the next line.
        const ends = !string && !COMMENT.test(line) && LINE_ENDS.test(line.slice(-1) + value.charAt(following))
          && (/[)\]}]/.test(value.charAt(following)) || (lines.length <= 64 && SCHEME_ALONE.test(lines)
            ? NEXT_HEADER.test(value) : !WRAPPED.test(value.slice(end, bound)) && (!/(?<!\S)[A-Za-z]+$/.test(line) || AFTER_STRING.test(value))));
        const paragraph = ends ? 0 : value.slice(end, bound).search(PARAGRAPH_END) + 1;
        if (ends || (paragraph && !COMMENT.test(value.slice(end, end + paragraph)))) maskEnd = end + paragraph;
        // The first line of a header counts in full.
        if (ends) copied = Math.max(copied, start + `${lines}\n`.indexOf('\n'));
      }
      if (copied < maskEnd) range.end = copied + value.slice(copied, maskEnd).search(/[\s"'`]|$/);
    }
    last = maskEnd;
    range.end = range.start + value.slice(range.start, Math.min(range.end, maskEnd)).trimEnd().length;
    maskEnd = range.start + value.slice(range.start, maskEnd).trimEnd().length;
    if (range.end <= range.start) continue;
    for (; covering < assigned.length && assigned[covering]!.start <= range.start; covering++) covered = Math.max(covered, assigned[covering]!.end);
    if ((range.start === start && value[start - 1] === '=') || (covered > range.start && covered < maskEnd)) {
      // Another pass reads the assignment around the mask up to the next blank, also over an element.
      if (wordEnd < maskEnd) wordEnd = next(/\s/g, maskEnd);
      maskEnd = Math.max(maskEnd, Math.min(wordEnd, limit?.(index, range.start) ?? value.length));
    }
    covered = Math.max(covered, maskEnd);
    yield { ...range, prefixStart: index, header: true, maskEnd };
  }
}

// The words that end a name which means a login value itself. `keyboard`, `tokens` or `token_type` do not.
const LOGIN_NAME = /(?:password|passwd|passphrase|passcode|pwd|secret|token|(?:^|_)(?:jwt|otp|sid)|csrf|xsrf|(?:api|access|secret|private|auth|signing|encryption|client|master)_?key|sess(?:ion)?_?id)$/;
const COOKIE_NAME = /(?:^|_)cookies?$/;
// How each name ends that `loginNameKind` knows, in any spelling. Most names before a colon do not.
const LOGIN_NAME_END = /(?:pass(?:word|wd|phrase|code)|pwd|secret|token|jwt|otp|[cx]srf|key|id|session|cookies?)$/;
const LONGEST_NAME_END = 16;
const mayBeLoginName = (name: string) => LOGIN_NAME_END.test(name.slice(-LONGEST_NAME_END).toLowerCase());
// A name in quotes can have a blank before its separator. Two colons are part of an address or a selector.
const NAME_END = /(\\*["'`”’]|&(?:quot|apos|#(?:3[49]|x2[27]));)?\]?\s{0,8}(=>|:=|:(?!:)|=(?![=>~]))/.source;
const LOGIN_SEPARATOR = new RegExp(`(?<![\\w-])([\\w-]+)${NAME_END}[^\\S\\n]{0,64}(?:\\n[^\\S\\n]{0,64}(?=\\\\*["'\`]))?`, 'gi');
// A name of its own only behind a mask, such as `cookie:` or `otp:`.
const NAME_AT_EDGE = new RegExp(`[\\w-]{1,64}${NAME_END}`, 'iy');
// The state or part of an element in a selector: `input[type="password"]:focus {`. Outside a style element, `root` and
// `default` are left out, because they also occur as passwords.
const STYLE_STATE = new RegExp(`(?:-(?:webkit|moz|ms|o|internal)-[\\w-]+|(?:${[
  'active|after|any-link|autofill|before|blank|buffering|checked|defined|dir|disabled|empty|enabled|first(?:-child|-letter|-line|-of-type)?|focus(?:-visible|-within)?|fullscreen',
  'future|has|hidden|host(?:-context)?|hover|in-range|indeterminate|invalid|is|lang|last(?:-child|-of-type)?|link|modal|muted|not|nth-[a-z-]+|only-child|only-of-type|open|optional',
  'out-of-range|past|paused|placeholder-shown|playing|popover-open|read-only|read-write|required|scope|selected|state|target(?:-within)?|user-invalid|user-valid|valid|visible|visited|where',
].join('|')}))(?![\\w-])`, 'iy');
const ANY_STATE = /-?[a-z][a-z-]*(?![\w-])/iy;
// What stands before a name in an attribute selector: `[type="`, or a bracket that no word stands before in a string.
const ATTRIBUTE_VALUE = /\[[\w-]+\s?[~|^$*]?=\s?(?:\\*["'][^"'\]\n]*)?$/;
const ATTRIBUTE_ALONE = /["'`]\[$/;
const STRING_END = /["'`]\s*[,)]/y;
// A selector goes on up to its brace on one line, or on the next one after a comma. Of its words, only the names of
// headings have digits.
const LINE_WITHOUT_COMMA = /(?<![,\s])[^\S\n]*\n/;
const WORD_WITH_DIGIT = /[\s,>+~](?!h[1-6](?![\w-]))[a-z-]*\d/i;
// What stands before a custom property of a style rule, `{--token: 4px;`, and the values that it can have.
const STYLE_PROPERTY = /(?:[{;}]|\*\/)\s*$/;
const STYLE_VALUE = /(?:[-+]?(?:\d{1,4}|\d*\.\d+|(?:\d+|\d*\.\d+)(?:%|px|r?em|r?ex|r?lh|ch|[dls]?v(?:[hwib]|min|max)|m?s|deg|g?rad|turn|fr|pt|pc|[cm]m|in))|#(?:[\da-f]{3,4}){1,2}|-{0,2}[a-z]+(?:-[a-z]+)*)(?![\w%.#-])|["'][a-z][a-z ,-]*["']/iy;
const WORD_BEFORE = /[a-z]+ $/i;
const NO_VALUE = /(?:null|undefined|true|false|none|nil)(?=[\s,;)\]}"'`\\]|$)|[,;)\]}]|[[{(]|\*+(?=\s|$)|\[REDACTED\]/iy;
// A tag that the text spells out after a value, or in its place.
const TAG_START = /<(?:input|textarea|select|button|iframe|div|span|label|img|meta)$/i;
const MAX_TAG_START = '<textarea'.length;
const QUOTED_TAG_END = /["'`]\s*\/?>/g;
const HAS_WORD = /[\p{L}\p{N}]/u;
const PLAIN_WORD = /^["'“‘(]*(?:\p{L}+(?:['’-]\p{L}+)*|\d{1,3}%?|\*+|\[REDACTED\])["'”’).,;!?…]*$|^[–—&/-]$/u;
const FUNCTION_WORD = /^\W*(?:an?|the|is|are|was|be|been|has|have|had|must|should|can|cannot|will|may|to|of|for|from|in|on|at|by|with|or|and|not|it|its|this|that|your|you|we|our|if|when|as)\b/i;

function wordsOfName(name: string): string {
  if (/^[a-z\d_]*$/.test(name)) return name;
  return name.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
}

/** Whether a name means a login value itself, such as `api_key`, `csrf-token` or `dbPassword`. */
export function isLoginValueName(name: string): boolean {
  return mayBeLoginName(name) && LOGIN_NAME.test(wordsOfName(name));
}

/** Whether a value is the name that stands before it, as in `ACCESS_TOKEN: "access_token"`. */
export function repeatsName(prefix: string, value: string): boolean {
  const name = /[\w-]{1,64}(?=\W{0,16}$)/.exec(prefix.slice(-80))?.[0];
  return name !== undefined && value.length <= 64 && wordsOfName(name) === wordsOfName(value);
}

/** Whether a text holds ordinary words only, so that hiding its copies would hide the words everywhere. */
export function isPlainText(text: string): boolean {
  return text.trim().split(/\s+/).every(word => /^\p{P}*\p{L}+(?:['’]\p{L}+)?\p{P}*$/u.test(word));
}

export interface LoginValueScope {
  /** Where the text starts that a name at this position can belong to. */
  start?(position: number): number;
  limit(prefixStart: number, payloadStart: number): number;
  /** Whether the text at this position is the content of a style element. */
  style?(position: number): boolean;
  /** The script that holds this position, and where it starts. */
  script?(position: number): { text: ScriptText; start: number } | undefined;
  /** What stands between a name and its value: another block, or a form control that takes the value. */
  between(nameLast: number, payloadStart: number): 'block' | 'control' | undefined;
}

/** Finds the next place of a sign for positions that mostly go up, so that each part of the text is searched once. */
function nextPlace(find: (position: number) => { start: number; end: number } | undefined) {
  let from = 0;
  let found: { start: number; end: number } | undefined = { start: -1, end: -1 };
  return (position: number) => {
    if (position < from || (found && found.start < position)) found = find(position);
    from = position;
    return found;
  };
}

/** What the words of a text are read with. Names without a value between them share the end of their word. */
function wordReader(value: string) {
  const sign = (pattern: RegExp) => nextPlace(position => {
    pattern.lastIndex = position;
    const match = pattern.exec(value);
    return match ? { start: match.index, end: pattern.lastIndex } : undefined;
  });
  let tail = { start: -1, end: -1 };
  return {
    blank: sign(/\s/g),
    brace: sign(/[{};]/g),
    quotedAt: quotedTextReader(value),
    equals: sign(/=/g),
    closingTag: sign(/(?:<|&lt;)\\?\/[a-z]/gi),
    quotedTagEnd: sign(new RegExp(QUOTED_TAG_END)),
    /** Where the run of `>` starts that ends at this position. */
    tagEnd(end: number) {
      if (tail.end !== end) {
        let start = end;
        while (start > 0 && value[start - 1] === '>') start--;
        tail = { start: start < end && value[start - 1] === '/' ? start - 1 : start, end };
      }
      return tail.start;
    },
  };
}

/** The end of a value without the end of a tag that the text spells out, and without a quote that opened before the name. */
function withoutClosing(reader: ReturnType<typeof wordReader>, value: string, prefixStart: number, start: number, end: number, from = 0): number {
  const text = value.slice(start, end);
  const quotedEnd = reader.quotedTagEnd(start);
  const tagEnd = Math.min(quotedEnd && quotedEnd.end <= end ? quotedEnd.start : end, Math.max(start, reader.tagEnd(end))) - start;
  const before = value.slice(Math.max(from, prefixStart - 200), prefixStart).split('\n').at(-1)!;
  const closing = ['"', "'", '`', '&quot;'].filter(quote => before.split(quote).length % 2 === 0).map(quote => text.indexOf(quote));
  const cut = Math.min(text.length, ...[tagEnd, ...closing].filter(index => index >= 0));
  // An unquoted value has no opening quote, so a quote at its end belongs to the text around it.
  let last = cut;
  while (last > 0 && /["'`\s]/.test(text[last - 1]!)) last--;
  while (last < cut && last > 0 && text[last - 1] === '\\') last--;
  return start + last;
}

const NO_END = { attribute: Infinity, tag: Infinity };
// A tag that a text spells out, a value in quotes inside it, and what can close either. A run of backslashes is read once.
const SPELLED = /<[a-z][\w:-]*|(=\s{0,8})?((?<!\\)\\*["'`]|&(?:quot|apos|#(?:3[49]|x2[27]));)|\/?>/gi;
const MAX_NESTED_TAGS = 6;

interface Enclosure { quote?: string; end: number; parent: Enclosure | undefined; depth: number }

/**
 * Read the tags that a text spells out by their own grammar, also over line breaks and inside one another. Tells for a
 * position where the quoted attribute value and the tag end that hold it. What has no closing sign has no end.
 */
function enclosingEnds(value: string): (position: number) => { attribute: number; tag: number } {
  if (!/<[a-z]/i.test(value)) return () => NO_END;
  const changes: Array<{ at: number; inside: Enclosure | undefined }> = [];
  let inside: Enclosure | undefined;
  const enter = (at: number, next: Enclosure | undefined) => {
    inside = next;
    changes.push({ at, inside });
  };
  for (const { 0: sign, 1: equals = '', 2: quote, index } of value.matchAll(SPELLED)) {
    const end = index + sign.length;
    if (sign.startsWith('<')) {
      // A new tag takes the place of one that did not end.
      const parent: Enclosure | undefined = inside?.quote === undefined ? inside?.parent : inside;
      const depth = (parent?.depth ?? 0) + 1;
      if (depth <= MAX_NESTED_TAGS) enter(end, { end: Infinity, parent, depth });
    } else if (quote === undefined) {
      if (!inside || inside.quote !== undefined) continue;
      inside.end = index;
      enter(end, inside.parent);
    } else {
      let closed = inside;
      while (closed && closed.quote !== quote) closed = closed.parent;
      if (closed) {
        // A quote between a separator and a word opens a value inside this one.
        if (!/[\s/<>\\]/.test(value[end] ?? ' ') && /[:=,([{]\s*$/.test(value.slice(Math.max(0, index - 8), index) + equals)) continue;
        closed.end = index + equals.length;
        enter(end, closed.parent);
      } else if (equals && inside && inside.quote === undefined) {
        enter(end, { quote, end: Infinity, parent: inside, depth: inside.depth });
      }
    }
  }
  let next = 0;
  return position => {
    while (next < changes.length && changes[next]!.at <= position) next++;
    while (next > 0 && changes[next - 1]!.at > position) next--;
    let enclosure = changes[next - 1]?.inside;
    const ends = { ...NO_END };
    if (enclosure?.quote === undefined) ends.tag = enclosure?.end ?? Infinity;
    for (; enclosure; enclosure = enclosure.parent) {
      if (enclosure.quote !== undefined) ends.attribute = Math.min(ends.attribute, enclosure.end);
    }
    return ends;
  };
}

type LoginNameKind = 'value' | 'cookie' | 'session' | undefined;

function loginNameKind(name: string, before: string): LoginNameKind {
  if (isLoginValueName(name)) return 'value';
  if (/^keys?$/i.test(name) && isLoginValueName(`${WORD_BEFORE.exec(before)?.[0] ?? ''}${name}`)) return 'value';
  const words = wordsOfName(name);
  return COOKIE_NAME.test(words) ? 'cookie' : words === 'session' ? 'session' : undefined;
}

/** How much of the names inside hidden values is read in one text, so that the time does not depend on their number. */
const MAX_NESTED_LENGTH = 64 * 1024;

interface LoginValuePlace {
  kind: NonNullable<LoginNameKind>;
  separator: string;
  /** Whether a word without quotes counts after a spaced equals sign. In a page it is often code. */
  spacedWord: boolean;
  nameQuoted: boolean;
  prefixStart: number;
  /** Where the text starts that the name belongs to. */
  from: number;
  start: number;
  /** Where the value ends at the latest. */
  bound: number;
  /** The same for a value that has no closing quote. */
  openBound: number;
  lineEnd: number;
  /** How far the words after the value tell whether it is a sentence, also behind the tag that holds it. */
  wordsBound: number;
  sameBlock: boolean;
}

/** Find the value after a name and its separator. `unclosed` holds the quotes that are known to stay open. */
function loginValueAt(value: string, place: LoginValuePlace, unclosed: Set<string>, reader: ReturnType<typeof wordReader>): (RedactionRange & { close: number }) | undefined {
  const { kind, separator, nameQuoted, prefixStart, from, start, bound, openBound, lineEnd, wordsBound, sameBlock } = place;
  OPENING_QUOTE.lastIndex = start;
  const opening = OPENING_QUOTE.exec(value)?.[0];
  // Probe's own reports show the ID of a session in backticks.
  if (kind === 'session' && opening === '`' && !nameQuoted) return undefined;
  if (opening) {
    const key = `${opening} ${bound}`;
    const quoted = unclosed.has(key) ? { start: start + opening.length } : reader.quotedAt(start, bound);
    if (!quoted) return undefined;
    // Once a quote stays open up to a place, every later one of its kind does too.
    if (quoted.end === undefined) unclosed.add(key);
    const end = quoted.end ?? withoutClosing(reader, value, prefixStart, quoted.start, lineEnd, from);
    if (!(quoted.end === undefined ? HAS_WORD : /\S/).test(value.slice(quoted.start, end)) || value.startsWith(REDACTED, quoted.start)) return undefined;
    return { start: quoted.start, end, close: quoted.close ?? end };
  }
  if (kind === 'session' || (separator === '=' && !place.spacedWord)) return undefined;
  // Behind a colon the value ends with the element that the text spells out around it.
  const elementEnd = separator === '=' ? Infinity : reader.closingTag(start)?.start ?? Infinity;
  const textEnd = Math.min(lineEnd, elementEnd);
  let end = Math.min(openBound, elementEnd, reader.blank(start)?.start ?? value.length);
  // The value of a cookie has a name of its own.
  if (kind === 'cookie' && (reader.equals(start)?.start ?? end) >= end) return undefined;
  end = withoutClosing(reader, value, prefixStart, start, end, from);
  const tagStart = Math.max(start, end - MAX_TAG_START);
  const tag = value.slice(tagStart, end).search(TAG_START);
  if (tag >= 0) end = tagStart + tag;
  const word = value.slice(start, end);
  if (!HAS_WORD.test(word)) return undefined;
  if (kind === 'cookie') {
    if (!word.includes('=')) return undefined;
    end = withoutClosing(reader, value, prefixStart, start, textEnd, from);
  } else if (PLAIN_WORD.test(word)) {
    const plainEnd = sameBlock ? plainWordsEnd(value, start, end, Math.min(wordsBound, elementEnd)) : undefined;
    if (plainEnd === undefined) return undefined;
    end = withoutClosing(reader, value, prefixStart, start, Math.min(plainEnd, openBound), from);
  }
  return end > start ? { start, end, close: end } : undefined;
}

/** Read the ordinary words that follow on the line, up to the next name with a value. A sentence is not a value. */
function plainWordsEnd(value: string, start: number, firstEnd: number, lineEnd: number): number | undefined {
  let words = 1;
  let sentence = FUNCTION_WORD.test(value.slice(start, firstEnd));
  let end = firstEnd;
  for (let next = firstEnd; next < lineEnd;) {
    while (next < lineEnd && /\s/.test(value[next]!)) next++;
    const wordStart = next;
    while (next < lineEnd && !/\s/.test(value[next]!)) next++;
    const word = value.slice(wordStart, next);
    // A mask can stand for such a name and its value.
    if (!word || /[:=]|\[REDACTED\]/.test(word)) break;
    if (!PLAIN_WORD.test(word)) return end;
    words++;
    sentence ||= FUNCTION_WORD.test(word);
    end = next;
  }
  return words >= 3 && sentence ? undefined : end;
}

const startsAt = (pattern: RegExp, value: string, position: number) => {
  pattern.lastIndex = position;
  return pattern.test(value);
};

/**
 * Whether a colon belongs to a style rule: a selector goes on with a state, or a custom property starts with two dashes.
 * In a style element the grammar is known. Another text must show that it holds a rule.
 */
function isStyleRule(reader: ReturnType<typeof wordReader>, value: string, nameStart: number, start: number, inStyle: boolean): boolean {
  const before = value.slice(Math.max(0, nameStart - 128), nameStart);
  if (value.startsWith('--', nameStart)) return inStyle || (startsAt(STYLE_VALUE, value, start) && STYLE_PROPERTY.test(before));
  if (value[start - 1] !== ':') return false;
  const known = startsAt(STYLE_STATE, value, start);
  const stateEnd = STYLE_STATE.lastIndex;
  const bracket = value[start - 2] === ']';
  const selector = bracket || /[.#]$/.test(before);
  if (!known && !(inStyle && selector && startsAt(ANY_STATE, value, start))) return false;
  if (bracket && (ATTRIBUTE_VALUE.test(before) || ATTRIBUTE_ALONE.test(before))) return true;
  // In a script the selector is a string of its own. In a rule it goes on up to the brace.
  if (known && selector && !bracket && startsAt(STRING_END, value, stateEnd)) return true;
  const brace = reader.brace(start)?.start;
  if (brace === undefined || value[brace] !== '{') return false;
  if (inStyle && selector) return true;
  const rest = value.slice(stateEnd, Math.min(brace, stateEnd + 1_024));
  // In a style element a list of selectors can start with the name of an element.
  if (inStyle) return true;
  if (stateEnd + rest.length < brace) return false;
  if (!selector) return /^(?:\([^()]*\))?\s*$/.test(rest);
  return !LINE_WITHOUT_COMMA.test(rest) && !WORD_WITH_DIGIT.test(rest) && !/^\{\s*["']/.test(value.slice(brace, brace + 64));
}

const CASE_LABEL = /\bcase\s*["']?[\w$.]*$/;
const CONDITION = /\?\s*["']?[\w$.]*$/;
const JSON_NUMBER = /-?\d[\d.eE+-]*(?=[\s,}\]])/y;

// A number as the whole value of an object or list, with the bracket that closes it or the next name behind it.
const OBJECT_NUMBER = /-?\d+(?:\.\d+)?(?:e[-+]?\d+)?(?=\s*(?:[}\])](?![\w$-])|,\s*(?:[}\])]|\\*["'`]|&(?:quot|apos|#(?:3[49]|x2[27]));|:?[\w$-]{1,64}\s*(?::|=>))))/iy;
const IN_OBJECT = /[{,([]\s*:?$/;

/** Where the number ends that is the value of a name in an object. In another text, a comma or bracket can belong to the value. */
function objectNumberEnd(value: string, nameStart: number, nameQuoted: boolean, separator: string, start: number): number | undefined {
  if ((separator !== ':' && separator !== '=>') || !startsAt(OBJECT_NUMBER, value, start)) return undefined;
  return nameQuoted || IN_OBJECT.test(value.slice(Math.max(0, nameStart - 16), nameStart)) ? OBJECT_NUMBER.lastIndex : undefined;
}

/** A range without the blanks at its end. */
function trimmedRange(value: string, start: number, bound: number): RedactionRange & { close: number } {
  let end = bound;
  while (end > start && /\s/.test(value[end - 1]!)) end--;
  return { start, end, close: end };
}

interface ScriptPlace {
  /** Where the value ends, when it is an expression of the code. */
  end?: number | undefined;
  /** Where the string ends that holds the name. A value without quotes does not go past it. */
  stringEnd?: number | undefined;
  /** Whether a value that was found can be one. */
  counts?(found: string): boolean;
}

/**
 * What the grammar of a script tells about a name with a separator, or undefined when no value follows. In code a value
 * without quotes is an expression, which counts only when it spells out a value. A label or a condition has none of its own.
 */
function scriptPlace(value: string, { text, start: from }: { text: ScriptText; start: number }, name: { start: number; end: number; quote: string }, separator: string, start: number): ScriptPlace | undefined {
  const separatorPart = text.partAt(name.end + name.quote.length - from);
  if (separatorPart?.comment) return {};
  const part = text.partAt(name.end - 1 - from);
  if (separatorPart) {
    if (name.quote && startsAt(JSON_NUMBER, value, start)) return { end: JSON_NUMBER.lastIndex };
    // The string ends right after the separator, so that what follows is code.
    if (from + separatorPart.end - 1 === start) return { counts: looksLikeValue };
    // What a template puts in, and tags alone, are no value.
    const closed = value[from + separatorPart.start] === value[from + separatorPart.end - 1];
    return { stringEnd: closed ? from + separatorPart.end - 1 : undefined, counts: found => HAS_WORD.test(found.replace(/\$\{[^{}]*\}?|<[^<>]*>?/g, '')) };
  }
  const nameStart = part && name.quote ? part.start : name.start - from;
  const before = value.slice(from + Math.max(0, nameStart - 64), from + nameStart);
  if (before.includes('case') && CASE_LABEL.test(before)) return undefined;
  const condition = before.includes('?') && CONDITION.test(before);
  if (startsAt(OPENING_QUOTE, value, start)) return condition ? { counts: looksLikeValue } : {};
  // A word after a spaced equals sign is read as in other text. At the start of a line, a name can also belong to a text
  // that is no code.
  if (separator === '=' || (!condition && !name.quote && separator !== '=>' && !/[{,.]/.test(text.signBefore(nameStart)))) return {};
  const end = text.expressionEnd(start - from);
  return text.holdsValue(start - from, end) ? { end: from + end } : undefined;
}

// The tags of words in a line that the text spells out between a name and its value: `<b>Token:</b> <code>`.
const WORD_TAG = '(?:a|b|code|em|font|i|kbd|mark|samp|small|span|strong|tt|u|var)';
const TAGS_BEFORE_VALUE = new RegExp(`(?:(?:<|&lt;)(?:${WORD_TAG}(?:\\s[^<>\\n]{0,200}?)?|\\\\?/${WORD_TAG})(?:>|&gt;)[^\\S\\n]{0,8}){1,8}`, 'iy');

/** Find the values that follow a login name and a colon, or another separator that `assignmentRanges` does not read. */
function* loginValueRanges(value: string, scope?: LoginValueScope, spacedWord = false): Iterable<CredentialRange> {
  const separators = new RegExp(LOGIN_SEPARATOR);
  const unclosed = new Set<string>();
  let enclosedAt: ReturnType<typeof enclosingEnds> | undefined;
  let reader: ReturnType<typeof wordReader> | undefined;
  let newline = -1;
  let covered = 0;
  let nestedLength = MAX_NESTED_LENGTH;
  for (let match = separators.exec(value); match; match = separators.exec(value)) {
    const nameEnd = match.index + match[1]!.length;
    const afterSeparator = separators.lastIndex;
    separators.lastIndex = nameEnd;
    if (!mayBeLoginName(match[1]!)) continue;
    const nameQuoted = match[2] !== undefined;
    const separator = match[3]!;
    const start = separator !== '=' && startsAt(TAGS_BEFORE_VALUE, value, afterSeparator) ? TAGS_BEFORE_VALUE.lastIndex : afterSeparator;
    NO_VALUE.lastIndex = start;
    if (start >= value.length || NO_VALUE.test(value)) continue;
    // The assignment rule reads a value that directly follows the name and the equals sign.
    if (separator === '=' && !nameQuoted && value[nameEnd] === '=' && start === nameEnd + 1) continue;
    if (separator === ':' && isStyleRule(reader ??= wordReader(value), value, match.index, start, scope?.style?.(match.index) === true)) continue;
    const between = scope?.between(nameEnd - 1, start);
    if (between === 'control') continue;
    const script = scope?.script?.(match.index);
    const code = script && scriptPlace(value, script, { start: match.index, end: nameEnd, quote: match[2] ?? '' }, separator, start);
    if (script && !code) continue;
    const numberEnd = objectNumberEnd(value, match.index, nameQuoted, separator, start) ?? Infinity;
    // The quotes around a name alone do not hold its value.
    const enclosing = (enclosedAt ??= enclosingEnds(value))(nameQuoted ? start : nameEnd - 1);
    // The arrow of `name => value` does not end a tag.
    const tagEnd = separator === '=>' && enclosing.tag < start ? Infinity : enclosing.tag;
    // The search goes on from the last line break, so that a text without one is read once.
    if (newline < start) newline = (value.indexOf('\n', start) + 1 || value.length + 1) - 1;
    const hidden = covered;
    for (const prefixStart of nameStarts(match.index < hidden && hidden < nameEnd ? hidden : match.index, nameEnd, scope)) {
      const before = value.slice(Math.max(0, prefixStart - 16), prefixStart);
      const kind = loginNameKind(value.slice(prefixStart, nameEnd), before);
      // A style rule for a class or an ID, such as `.token:hover`. More than one asterisk stands for a masked value.
      if (!kind || (/(?:^|[^\w)\]*]|(?<!\*)\*)[.#]$/.test(before) && !/\s$/.test(match[0]))) continue;
      // A name inside a hidden value only tells which part of it the page can repeat.
      const limit = Math.min(value.length, scope?.limit(prefixStart, start) ?? value.length);
      const bound = Math.min(limit, code?.end ?? enclosing.attribute, start < hidden ? Math.min(hidden, start + COPIED_LENGTH) : Infinity);
      if (start >= bound) continue;
      if (start < hidden && (nestedLength -= bound - start) < 0) continue;
      const openBound = Math.min(bound, tagEnd, code?.stringEnd ?? Infinity, numberEnd);
      const found = code?.end !== undefined ? trimmedRange(value, start, bound) : loginValueAt(value, {
        kind, separator, spacedWord, nameQuoted, prefixStart, from: scope?.start?.(prefixStart) ?? 0, start, bound, openBound, lineEnd: Math.min(openBound, newline), wordsBound: Math.min(start < hidden ? bound : limit, newline, numberEnd), sameBlock: !between || numberEnd !== Infinity,
      }, unclosed, reader ??= wordReader(value));
      if (!found || code?.counts?.(value.slice(found.start, Math.min(found.end, found.start + COPIED_LENGTH))) === false) continue;
      covered = Math.max(covered, found.close);
      if (found.end > found.start) yield { start: found.start, end: found.end, prefixStart };
    }
  }
}

/**
 * Where a name can start. Without a gap, the text of the block before stands right before it, and so does a value that
 * ends with its element. A name can also go on over elements, so every start counts.
 */
function nameStarts(first: number, nameEnd: number, scope?: LoginValueScope): number[] {
  const starts: number[] = [];
  for (let end = nameEnd; scope?.start && starts.length < 3;) {
    end = scope.start(end - 1);
    if (end <= first) break;
    starts.push(end);
  }
  return [first, ...starts.reverse()];
}

// A tag that a text spells out can name a value in another attribute: `<meta name="csrf-token" content="...">`.
const NAMED_VALUE = /\b(?:name|property|itemprop|http-equiv)\s{0,8}=\s{0,8}\\*["']?([\w-]{1,64})(?=[\\"'\s])[^<>]{0,200}?\s((?:content|value)\s{0,8}=\s{0,8})(?=\\*["'])/gi;
const VALUE_NAMED = /\s((?:content|value)\s{0,8}=\s{0,8})(?=((\\*["'])[^"'<>]{1,500}\3[^<>]{0,200}?\s(?:name|property|itemprop|http-equiv)\s{0,8}=\s{0,8}\\*["']?([\w-]{1,64})(?=[\\"'\s/>])))/gi;
const BETWEEN_VARIABLES = /["']\s*(?:[,;]|(?:const|let|var)\s)/;
const IN_TAG = /<[a-z][\w:-]*\s[^<>]*$/i;

function* namedValueRanges(value: string): Iterable<CredentialRange> {
  if (!/(?:content|value)\s{0,8}=\s{0,8}\\*["']/i.test(value)) return;
  const found = [
    ...[...value.matchAll(NAMED_VALUE)].map(({ 0: text, 1: name, 2: attribute, index }) => ({ index, text, name: name!, attribute: attribute!, start: index + text.length })),
    ...[...value.matchAll(VALUE_NAMED)].map(({ 0: text, 1: attribute, 2: after, 4: name, index }) => ({ index, text: text + after, name: name!, attribute: attribute!, start: index + text.length })),
  ];
  for (const { index, text, name, start, attribute } of found) {
    if (!isLoginValueName(name) && !/^set-cookie$/i.test(name)) continue;
    // With blanks around the equals sign, two variables in code look the same.
    const spaced = /\s=|=\s/.test(text);
    const variables = (spaced || BETWEEN_VARIABLES.test(text)) && !IN_TAG.test(value.slice(Math.max(0, index - 512), index + 1));
    if (spaced && variables) continue;
    const quoted = quotedText(value, start, Math.min(value.length, start + 4_096));
    // So do two that a comma, a semicolon or a declaration separates, unless the value has letters and digits.
    if (variables && quoted && !looksLikeValue(value.slice(quoted.start, quoted.end))) continue;
    if (quoted?.end !== undefined && /\S/.test(value.slice(quoted.start, quoted.end))) yield { start: quoted.start, end: quoted.end, prefixStart: start - attribute.length };
  }
}

function loginRanges(value: string, scope?: LoginValueScope, spacedWord = false): CredentialRange[] {
  // Every separator between a name and its value has one of these.
  if (!/[:=]/.test(value)) return [];
  return [...loginValueRanges(value, scope, spacedWord), ...namedValueRanges(value)].sort((left, right) => left.start - right.start);
}

/** Mask the credentials of known forms only: bearer tokens, values under a sensitive name, and known key prefixes. */
export function redactKnownCredentials(value: string): string {
  const text = value.replace(BEARER_WORD, 'Bearer ');
  return applyRedactions(text, mergeRanges(knownCredentialRanges(text))).value;
}

/** The same ranges as `redactKnownCredentials` masks, one list for each rule. */
function knownCredentialRanges(value: string): RedactionRange[] {
  let text = value;
  const read = (rule: (text: string) => Iterable<RedactionRange>) => {
    const ranges = [...rule(text)];
    // Each rule reads the text that the one before has masked. A filler of equal length keeps the positions.
    text = fillRanges(text, ranges);
    return ranges;
  };
  const bearers = read(bearerRanges);
  const withoutBearers = text;
  const assignments = read(masked => assignmentRanges(masked, true, undefined, KNOWN_ASSIGNMENT_KEY));
  const others = [read(secretRanges), read(masked => mergeRanges(loginRanges(masked, undefined, true)))].flat();
  return [...bearers, ...assignments, ...others, ...quotedInsideRanges(withoutBearers, assignments, KNOWN_ASSIGNMENT_KEY)];
}

const fillRanges = (value: string, ranges: Iterable<RedactionRange>) => replaceRanges(value, ranges, ({ start, end }) => '*'.repeat(end - start));

function mergeRanges(ranges: RedactionRange[]): RedactionRange[] {
  const merged: RedactionRange[] = [];
  let previous: RedactionRange | undefined;
  for (const { start, end } of ranges.sort((left, right) => left.start - right.start)) {
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else merged.push(previous = { start, end });
  }
  return merged;
}

function redactString(input: string): string {
  const value = input.replace(BEARER_WORD, 'Bearer ');
  const found = knownCredentialRanges(value);
  const inQuotes = found.filter(({ start, end }) => isQuote(value[start - 1]) && value[start - 1] === value[end]);
  const withQuotes = ({ start, end }: RedactionRange) => ({ start: start - 1, end: end + 1 });
  const known = mergeRanges(found);
  const others = inQuotes.length ? mergeRanges([...known, ...inQuotes.map(withQuotes)]) : known;
  // Plain names are also read on their own: the quotes after a longer name can hide where the value of a plain one ends.
  const lines = [PLAIN_NAME, WHOLE_NAME].flatMap(kind => [...authorizationRanges(value, others, kind)]);
  // A pair can end where the mask of a known form begins.
  const pairs = new Map<string, boolean>();
  const words = [...new Set([value, fillRanges(value, known)])].flatMap(text => [...credentialWordRanges(text, pairs)]);
  const merged = words.length || lines.length ? mergeRanges([...known, ...words, ...lines]) : known;
  // A mask that goes past one quote of a quoted value takes both in, so that a second pass reads the same text.
  const ends = new Map(inQuotes.length ? merged.map(({ start, end }) => [start, end]) : []);
  const quoted = inQuotes.filter(({ start, end }) => ends.get(start) !== end).map(withQuotes);
  return applyRedactions(value, quoted.length ? mergeRanges([...merged, ...quoted]) : merged).value;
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
  /** Where the values end that follow a login name and a colon. */
  login?: LoginValueScope | undefined;
  ranges: SnapshotCredentialSpan[] | undefined;
}

/** Whether the assignment rules know a name in this text. A login name, such as `pwd`, can be another one. */
export function hasKnownAssignmentName(text: string): boolean {
  return SENSITIVE_ASSIGNMENT_KEY.test(text) || SENSITIVE_KEY_PATTERN.test(text);
}

/** Whether an attribute with this name has its whole value masked. */
export function isSensitiveAttributeName(name: string): boolean {
  return hasKnownAssignmentName(name) || isLoginValueName(name);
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

const isQuote = (character: string | undefined) => character === '"' || character === "'";

/**
 * Find the quoted values that begin inside one of the `assigned` values and go on after the blank that ends it, as in
 * `token=a&password="b c"`. Each one is given in two parts, without that blank and the closing quote, so that another
 * pass reads the same values.
 */
function* quotedInsideRanges(
  value: string, assigned: readonly CredentialRange[], names: RegExp, limit?: SnapshotCredentialCollector['limit'],
): Iterable<CredentialRange> {
  const key = /\w+/g;
  const nonBlank = /\S/g;
  /** The closing quote, or undefined when there is none in the scope of the name. */
  const closingQuote = (opening: number, name: number) => {
    if (opening + 1 >= value.length) return undefined;
    const bound = Math.min(value.length, limit?.(name, opening + 1) ?? value.length);
    let end = opening + 1;
    while (end < bound && value[end] !== value[opening]) end += value[end] === '\\' ? 2 : 1;
    return end < bound ? end : undefined;
  };
  for (const { start, end, prefixStart } of assigned) {
    if (isQuote(value[start - 1])) continue;
    key.lastIndex = isQuote(value[start]) ? (closingQuote(start, prefixStart!) ?? start) + 1 : start;
    for (let name = key.exec(value); name && name.index < end; name = key.exec(value)) {
      const opening = key.lastIndex + 1;
      if (opening >= end || value[opening - 1] !== '=' || !isQuote(value[opening]) || !(names.test(name[0]) || isLoginValueName(name[0]))) continue;
      const close = closingQuote(opening, name.index);
      if (close === undefined) continue;
      key.lastIndex = close + 1;
      if (close < end) continue;
      nonBlank.lastIndex = end;
      const rest = nonBlank.exec(value)!.index;
      if (rest < close) {
        if (opening + 1 < end) yield { start: opening + 1, end, prefixStart: name.index };
        yield { start: rest, end: close, prefixStart: name.index };
      }
      break;
    }
  }
}

/** Add the known credentials that start where a masked copy ends, as another pass would read them. */
export function withCredentialsAfter(value: string, copies: RedactionRange[]): RedactionRange[] {
  if (!copies.length) return copies;
  const edges = new Set(copies.map(({ end }) => end));
  const named = copies.some(({ end }) => (NAME_AT_EDGE.lastIndex = end, NAME_AT_EDGE.test(value)));
  if (!named && !/bearer|sk_|ghp_|xox/i.test(value)) return copies;
  const found = [
    ...(named ? loginRanges(fillRanges(value, copies)) : []),
    ...credentialRangesAtSpanEdges(value, edges, /Bearer\s+/gi, /[A-Za-z0-9._~+/=-]+/y, true),
    ...credentialRangesAtSpanEdges(value, edges, /sk_(?:live|test)_|ghp_/g, /[A-Za-z0-9]+/y),
    ...credentialRangesAtSpanEdges(value, edges, /xox[baprs]-/g, /[A-Za-z0-9-]+/y),
  ].filter(({ prefixStart }) => edges.has(prefixStart!));
  return found.length ? mergeRanges([...copies, ...found]) : copies;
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

/** Fit each login value whose name stands in an assigned value to the mask of that value. */
function withinAssignments(
  value: string, logins: CredentialRange[], assignments: readonly CredentialRange[], limit: SnapshotCredentialCollector['limit'],
): CredentialRange[] {
  let next = 0;
  let wordEnd = 0;
  return logins.flatMap(login => {
    while (next < assignments.length && assignments[next]!.end <= login.prefixStart!) next++;
    const assigned = assignments[next];
    if (!assigned || assigned.start > login.prefixStart! || login.end <= assigned.end) return [login];
    const quote = value[assigned.start - 1]!;
    // The quotes around an assigned value end every value inside them.
    if (/["']/.test(quote) && value[assigned.end] === quote) {
      return login.start < assigned.end ? [{ ...login, end: assigned.end }] : [];
    }
    if (login.start > assigned.end) return [login];
    // Another pass reads the assignment around the mask up to the next blank.
    if (wordEnd < login.end) wordEnd = login.end + value.slice(login.end).search(/\s|$/);
    return [{ ...login, maskEnd: Math.max(login.end, Math.min(wordEnd, limit?.(assigned.prefixStart!, assigned.start) ?? value.length)) }];
  });
}

/** Merge secret ranges before replacing so overlapping rules cannot hide one another. */
export function snapshotTextRedactions(
  value: string, formValueRanges: readonly RedactionRange[] = [], spanEdges?: ReadonlySet<number>,
  collector?: SnapshotCredentialCollector,
): RedactionRange[] {
  const hasCredentialPrefix = /(?:=|bearer|sk_|ghp_|xox|authorization)/i.test(value);
  const assignments = hasCredentialPrefix ? [...assignmentRanges(value, true, collector?.limit, KNOWN_ASSIGNMENT_KEY)] : [];
  const logins = withinAssignments(value, loginRanges(value, collector?.login), assignments, collector?.limit);
  if (!formValueRanges.length && !hasCredentialPrefix && !logins.length) return [];
  const sources: Iterable<CredentialRange>[] = [formValueRanges, logins];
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
    const quotedInside = quotedInsideRanges(value, assignments, KNOWN_ASSIGNMENT_KEY, collector?.limit);
    if (AUTHORIZATION_KEY.test(value)) {
      const authorizations = [...assignmentRanges(value, true, collector?.limit, AUTHORIZATION_KEY)];
      const assigned = [...assignments, ...authorizations].sort((left, right) => left.start - right.start);
      sources.push(authorizations, authorizationValueRanges(value, assigned, collector), quotedInside,
        quotedInsideRanges(value, authorizations, AUTHORIZATION_KEY, collector?.limit));
    } else sources.push(quotedInside);
  }
  const ranges = sources.map(source => source[Symbol.iterator]());
  const next = ranges.map(range => range.next().value as CredentialRange | undefined);
  const merged: RedactionRange[] = [];
  // A copy can leave out the characters that fill up a token, so its span is collected with and without them.
  const words = credentialSpans(value);
  const filled = credentialSpans(value);
  let login = false;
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
      // Two masks without a gap would be read as one value again.
      const previous = merged.at(-1);
      const joins = previous?.end === start && (login || sources[index] === logins);
      appendRedaction(merged, { start: joins ? previous.start : start, end: range.maskEnd ?? end });
      login = sources[index] === logins;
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
    if (start === end || (end - start === REDACTED.length && value.startsWith(REDACTED, start))) continue;
    if (start < offset) throw new Error('Redaction ranges overlap');
    chunks.push(value.slice(offset, start), replacement(range));
    offset = end;
  }
  return chunks.length ? chunks.join('') + value.slice(offset) : value;
}
