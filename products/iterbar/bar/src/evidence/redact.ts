import type { EvidenceEvent, SerializedValue } from "catchfn";

/** What a sensitive value is replaced with, as catchfn writes it. */
export const REDACTED = "[REDACTED]";
/** What a card number is replaced with, as catchfn's `redactString` writes it. */
const CARD_MASK = "XXXX-XXXX-XXXX-XXXX";

/**
 * Names whose value is a credential or personal data: catchfn's own sensitive key patterns (those its `redactObject`
 * uses, with `api key` and `access key` also spelled with a space), plus cookies and sessions.
 */
const SENSITIVE_NAME =
  /password|passwd|pwd|secret|token|api[\s_-]?key|access[\s_-]?key|auth|credit[_-]?card|card[_-]?number|cvv|ssn|social[_-]?security|cookie|session/i;
/** Header names whose whole value, to the end of the line, is a credential (`Authorization: Basic …`, a cookie list). */
const HEADER_NAME = /^(?:proxy-)?authorization$|^(?:set-)?cookie$/i;

/**
 * A name and the separator after it (`name=`, `name: `), starting at the beginning of a word. Each word is tried once,
 * so the scan stays linear however long a logged word is. A quoted name (`"name":`) is left to {@link QUOTED_NAME_END}.
 */
const NAMED = /(^|[^\w-])((?:api|access)[ \t]+key|[\w-]+)((?:\\*["'])?[ \t]*[:=][ \t]*)/g;
/** The closing quote of a quoted name and the separator after it (`": `); the quote's escaping is counted on its own. */
const QUOTED_NAME_END = /["'][ \t]*[:=][ \t]*/g;
/** A placeholder standing alone where a value would be; its argument is masked instead. */
const PLACEHOLDER_VALUE = /^%[sdifoOc]$/;
/** What may follow the quote that closes a quoted text: a JSON delimiter or the line's end. */
const QUOTED_TEXT_END = /[ \t]*(?:[,}\]\r\n]|$)/y;
/** JSON escapes that stand for one character, by the letter after the backslash. */
const JSON_ESCAPES = new Map([["/", "/"], ['"', '"'], ["'", "'"], ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]]);
/** The opening quote of a quoted value, escaped at any level (`"`, `\"`, `\\\"`). */
const QUOTE_START = /\\*["']/y;
/** A bare value: to the end of the line or the next pair separator, however many words it has. */
const BARE = /[^\r\n,;&"'}\]]+/y;
/** The rest of the line, for a header's value. */
const REST_OF_LINE = /[^\r\n]*/y;
/**
 * An HTTP credential written out without its header name, the scheme in any case: `Bearer <token>`, `Basic <credentials>`,
 * `Digest <parameters>` (to the end of the line), `Negotiate <token>` or `Token <token>`. A `%` in the token
 * (`Bearer x%j`) is part of it.
 */
const SCHEME_CREDENTIAL = /\b(bearer|basic|digest|negotiate|token)[ \t]+([\w.~+/%-]+=*|\uE000)/gi;
/**
 * Schemes that are also ordinary words: written in lowercase and followed by a plain lowercase word they are prose
 * (`basic setup`), unless that word is Basic credentials (base64 of `user:password`).
 */
const WORD_SCHEME = /^(?:basic|token)$/i;
/**
 * A URL's user info: from the `//` that starts the authority (after a scheme, or on its own, not inside a path) through the authority's
 * last `@`, so a password holding `@` goes too. catchfn's `redactUrl` strips it from network URLs.
 */
const URL_USERINFO = /(?<![\w/.~%-])(\/{2,})[^\s/?#]*@/g;
/**
 * What names a credential in a console message: a sensitive name, an HTTP auth scheme's name, a `key` parameter or URL
 * user info (also holding quotes or angle brackets, which a URL parser percent-encodes). Every argument the call prints
 * after one is masked whole.
 */
const CUE = new RegExp(String.raw`${SENSITIVE_NAME.source}|\b(?:bearer|basic|digest|negotiate)\b|[?&;]key=|${URL_USERINFO.source}`, "i");
/**
 * A `%` letter that is not one of Chromium's placeholders (`%j`), and not a percent-encoding (`%E2`): one who wrote it
 * may have meant it to take an argument, so which argument a later name is for is uncertain.
 */
const SPECIFIER = /%(?![\da-f]{2})[a-z_]/i;
/** A query or cookie parameter's name (percent-encoded or not) and `=`; its value follows. */
const PARAMETER = /[?&;]([^=&#;?\s"'<>]+)=/g;
/** A sensitive parameter's value, to the next `&` (a `;` is part of it, as `URLSearchParams` reads it). */
const PARAMETER_VALUE = /[^&#\s"']*/y;
/** A console format placeholder, as Chromium reads them: any other `%` and letter is printed as written. */
const PLACEHOLDER = /%[sdifoOc%]/g;
/** Card numbers, which catchfn's `redactString` masks too. */
const CARD_NUMBER = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
/** What stands in a console message for an argument that is not a string (an object, an array): one opaque character. */
const STAND_IN = "\uE000";

/** A part of a text to replace: `[start, end)` and what goes in its place. */
interface Mask {
  start: number;
  end: number;
  replacement: string;
  /** Where the name, scheme or URL part that makes it sensitive starts. */
  cause: number;
}

/** Where the bracketed value at `start` ends: past its matching close (nested ones and quoted strings skipped), or the text's end. */
function bracketedEnd(text: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[" || char === "{") {
      depth += 1;
    } else if ((char === "]" || char === "}") && --depth === 0) {
      return index + 1;
    }
  }
  return text.length;
}

/** Where the quoted value starting at `from` ends, before its closing `quote` (escaped as it opened), or the text's end. */
function quotedEnd(text: string, from: number, quote: string): number {
  if (quote.length === 1) {
    for (let index = from; index < text.length; index += 1) {
      if (text[index] === "\\") index += 1;
      else if (text[index] === quote) return index;
    }
    return text.length;
  }
  // An escaped quote closes only where it is not itself escaped one level deeper.
  for (let index = text.indexOf(quote, from); index !== -1; index = text.indexOf(quote, index + 1)) {
    if (text[index - 1] !== "\\") return index;
  }
  return text.length;
}

/**
 * Where a header line that a quoted text opens (`"Cookie: a=1; b=2", …`) ends: before the quote that closes that text
 * (`quote`, escaped as it opened, and followed by a JSON delimiter or the line's end), or at the line's end.
 */
function quotedHeaderEnd(text: string, start: number, quote: string): number {
  // The scan stops at that quote, so the work is bounded by the header's own value.
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "\n" || text[index] === "\r") return index;
    const at = index - quote.length + 1;
    if (text[index] !== quote.at(-1) || at < start || text[at - 1] === "\\" || !text.startsWith(quote, at)) continue;
    QUOTED_TEXT_END.lastIndex = index + 1;
    if (QUOTED_TEXT_END.test(text)) return at;
  }
  return text.length;
}

/**
 * The value at `start` after a sensitive name: a header's whole line (or its quoted text, when `quote` opened it), or one
 * bracketed, quoted (inside its quotes) or bare value.
 */
function valueAt(text: string, start: number, header: boolean, quote = ""): [number, number] {
  if (header && quote) return [start, quotedHeaderEnd(text, start, quote)];
  const first = text[start];
  const pattern = header ? REST_OF_LINE : BARE;
  if (!header && (first === "[" || first === "{")) return [start, bracketedEnd(text, start)];
  if (!header) {
    QUOTE_START.lastIndex = start;
    const quote = QUOTE_START.exec(text)?.[0];
    if (quote) return [start + quote.length, quotedEnd(text, start + quote.length, quote)];
  }
  pattern.lastIndex = start;
  return [start, start + (pattern.exec(text)?.[0].length ?? 0)];
}

/**
 * Masks the value at `start` after a sensitive name that starts at `cause`, and returns where the scan goes on: past the
 * value, or at `next` when there is none here (the value may itself be a sensitive pair, `note: token=…`).
 */
function maskValue(text: string, masks: Mask[], start: number, header: boolean, cause: number, next: number, quote = ""): number {
  const [from, to] = valueAt(text, start, header, quote);
  if (to > from && !PLACEHOLDER_VALUE.test(text.slice(from, to))) {
    masks.push({ start: from, end: to, replacement: REDACTED, cause });
    return to;
  }
  // No value here, or a placeholder: an empty mask still marks the argument that starts at this place as named.
  masks.push({ start: from, end: from, replacement: "", cause });
  return next;
}

/** The value after each sensitive unquoted name in `text`; a header name's value is the rest of its line. */
function namedValues(text: string, masks: Mask[]): void {
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(text); match; match = NAMED.exec(text)) {
    const name = match[2]!;
    const nameEnd = match.index + match[1]!.length + name.length;
    // A quoted name is a JSON member, read whole by quotedNames. An unquoted header name starts a header line, also
    // inside a quoted text (`"Cookie: a=1; b=2"`).
    if (/["']/.test(match[3]!) || !SENSITIVE_NAME.test(name)) {
      NAMED.lastIndex = nameEnd;
      continue;
    }
    // A header line a quoted text opens ends with that text: its quote, and the backslashes escaping it.
    let open = match.index;
    while (/["']/.test(match[1]!) && text[open - 1] === "\\") open -= 1;
    const quote = /["']/.test(match[1]!) ? text.slice(open, match.index + 1) : "";
    NAMED.lastIndex = maskValue(text, masks, match.index + match[0].length, HEADER_NAME.test(name), nameEnd - name.length, nameEnd, quote);
  }
}

/**
 * Where the name whose closing quote is at `close` starts: past its opening quote (the same quote, escaped as often),
 * or, when that is not on its line after `bound`, at the line's start or `bound`. A double quote, escaped as often,
 * that comes before an apostrophe's opening one may open a text the apostrophe is inside (`"password':hint"`), or be
 * part of the name (`'session "main"'`): when `enclosing` is set, `inside` is where it is, and both names are read.
 * Each scan stays between `bound` and `close`, so the scans stay linear.
 */
function quotedNameStart(text: string, close: number, quote: string, escapes: number, bound: number, enclosing: boolean): { start: number; inside?: number } {
  let inside: number | undefined;
  let index = close - 1;
  for (; index >= bound && text[index] !== "\n" && text[index] !== "\r"; index -= 1) {
    if (text[index] !== quote && (!enclosing || quote !== "'" || text[index] !== '"')) continue;
    let before = index;
    while (before > bound && text[before - 1] === "\\") before -= 1;
    if (index - before === escapes && text[index] === quote) return { start: index + 1, inside };
    if (index - before === escapes) inside ??= index;
    index = before;
  }
  return { start: index + 1, inside };
}

/**
 * The value after each sensitive quoted name in `text` (`"name": `, or `\"name\":` in JSON escaped at any level),
 * the name read whole, however long and whatever it holds (`"session.id"`, `"token!"`). Names are read with each quote
 * closing only its own kind, and again with an apostrophe also inside a double-quoted name (`"password':hint"`); the
 * values both readings find are masked.
 */
function quotedNames(text: string, masks: Mask[]): void {
  quotedNamesRead(text, masks, false);
  quotedNamesRead(text, masks, true);
}

function quotedNamesRead(text: string, masks: Mask[], enclosingQuotes: boolean): void {
  let bound = 0;
  // The double quote of a name that an apostrophe was found inside, and that apostrophe: the name goes on to the
  // double quote's own close, so the scans after it go back to that quote.
  let enclosing = -1;
  let insideClose = -1;
  QUOTED_NAME_END.lastIndex = 0;
  for (let match = QUOTED_NAME_END.exec(text); match; match = QUOTED_NAME_END.exec(text)) {
    let close = match.index;
    while (close > bound && text[close - 1] === "\\") close -= 1;
    const { start, inside } = quotedNameStart(text, close, text[match.index]!, match.index - close, bound, enclosingQuotes);
    // An apostrophe whose opening one is the apostrophe found inside a name is inside it too ("password':token':session").
    const stillInside = inside === undefined && insideClose !== -1 && text[match.index] === "'" && start - 1 === insideClose;
    bound = match.index + match[0].length;
    const enclosed = inside !== undefined && SENSITIVE_NAME.test(text.slice(inside + 1, close));
    if (enclosed || SENSITIVE_NAME.test(text.slice(start, close))) {
      const opened = text[start - 1] === text[match.index] ? start - 1 - (match.index - close) : start;
      const cause = enclosed ? Math.min(opened, inside) : opened;
      bound = maskValue(text, masks, bound, false, cause, bound);
      QUOTED_NAME_END.lastIndex = bound;
    }
    if (inside === undefined && !stillInside) continue;
    // Each apostrophe's scan stops at the one before it, and the double quote's at that quote, so the scans stay linear.
    if (inside !== undefined) enclosing = inside;
    insideClose = match.index;
    bound = enclosing;
  }
}

/** Whether `value` is base64 (padded or not) of a `user:password` pair. */
function basicCredentials(value: string): boolean {
  try {
    return atob(value.padEnd(Math.ceil(value.length / 4) * 4, "=")).includes(":");
  } catch {
    return false;
  }
}

/** Credentials written out with their scheme (`bearer …`), a URL's user info and sensitive parameters, and card numbers. */
function writtenCredentials(text: string, masks: Mask[]): void {
  let lineMasked = 0;
  SCHEME_CREDENTIAL.lastIndex = 0;
  for (let match = SCHEME_CREDENTIAL.exec(text); match; match = SCHEME_CREDENTIAL.exec(text)) {
    const [whole, scheme, value] = match as unknown as [string, string, string];
    const start = match.index + whole.length - value.length;
    // The value may itself be a scheme (`token Bearer …`), so the scan goes on from it.
    SCHEME_CREDENTIAL.lastIndex = start;
    const prose = scheme === scheme.toLowerCase() && WORD_SCHEME.test(scheme) && /^[a-z]+$/.test(value) && !basicCredentials(value);
    if (match.index < lineMasked || prose) continue;
    const digest = /^digest$/i.test(scheme);
    if (!digest && (value === STAND_IN || PLACEHOLDER_VALUE.test(value))) {
      // An object or a placeholder in the credential's place: an empty mask marks the argument there.
      masks.push({ start, end: start, replacement: "", cause: match.index });
      continue;
    }
    REST_OF_LINE.lastIndex = start;
    // A Digest line is masked to its end once, so a repeated scheme on it is not scanned again.
    const end = digest ? (lineMasked = start + REST_OF_LINE.exec(text)![0].length) : start + value.length;
    masks.push({ start, end, replacement: REDACTED, cause: match.index });
  }
  for (const match of text.matchAll(URL_USERINFO)) {
    masks.push({ start: match.index + match[1]!.length, end: match.index + match[0].length, replacement: "", cause: match.index });
  }
  PARAMETER.lastIndex = 0;
  for (let match = PARAMETER.exec(text); match; match = PARAMETER.exec(text)) {
    const name = match[1]!;
    // Each valid escape is decoded on its own, so a malformed one elsewhere in the name (`%74oken%ZZ`) does not hide it.
    const decoded = name.replaceAll("+", " ").replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));
    if (SENSITIVE_NAME.test(decoded) || /^\s*key\s*$/i.test(decoded)) {
      // A public parameter's value is scanned on, for a parameter inside it (`?next=/x?key=…`).
      const start = PARAMETER.lastIndex;
      PARAMETER_VALUE.lastIndex = start;
      const end = start + PARAMETER_VALUE.exec(text)![0].length;
      // An empty value still marks the parameter as named here.
      masks.push({ start, end, replacement: end > start ? REDACTED : "", cause: match.index });
      PARAMETER.lastIndex = end;
    }
  }
  for (const match of text.matchAll(CARD_NUMBER)) {
    masks.push({ start: match.index, end: match.index + match[0].length, replacement: CARD_MASK, cause: match.index });
  }
}

/** The masks of one reading of a text. */
function scan(text: string): Mask[] {
  const found: Mask[] = [];
  namedValues(text, found);
  quotedNames(text, found);
  writtenCredentials(text, found);
  return found;
}

/**
 * `text` with its JSON escapes decoded at every level (`\u0042`, `\\u0042`, `\t`, `\"`), and where each of its characters
 * (and its end) is in `text`; undefined when it has none.
 */
function decoded(text: string): Reading | undefined {
  if (!text.includes("\\")) return undefined;
  let result = "";
  const at: number[] = [];
  let index = 0;
  while (index < text.length) {
    let run = index;
    while (text[run] === "\\") run += 1;
    const hex = run > index && text[run] === "u" && /^[\da-f]{4}$/i.test(text.slice(run + 1, run + 5));
    const char = hex ? String.fromCodePoint(Number.parseInt(text.slice(run + 1, run + 5), 16)) : JSON_ESCAPES.get(text[run]!);
    if (run > index && char !== undefined) {
      at.push(index);
      result += char;
      index = run + (hex ? 5 : 1);
    } else {
      const end = Math.max(run, index + 1);
      for (let copied = index; copied < end; copied += 1) at.push(copied);
      result += text.slice(index, end);
      index = end;
    }
  }
  if (result.length === text.length) return undefined;
  at.push(text.length);
  return { text: result, at };
}

/**
 * The parts of `text` to replace, in order and not overlapping: overlapping ones are joined into one `[REDACTED]`. The
 * text is read as written and with its JSON escapes decoded (`\u0042earer …`).
 */
function masksIn(text: string): Mask[] {
  const found = scan(text);
  const view = decoded(text);
  if (view) {
    for (const mask of scan(view.text)) found.push({ ...mask, start: view.at[mask.start]!, end: view.at[mask.end]!, cause: view.at[mask.cause]! });
  }
  return mergeMasks(found);
}

/** A reading of a text: what it reads as, and where each of its characters (and its end) is in the text. */
interface Reading {
  text: string;
  at: number[];
}

/** `text` with its percent escapes decoded (`%6Bey`) and `+` read as a space; undefined when it has none. */
function percentDecoded(text: string): Reading | undefined {
  if (!/%[\da-f]{2}|\+/i.test(text)) return undefined;
  let result = "";
  const at: number[] = [];
  for (let index = 0; index < text.length; ) {
    at.push(index);
    const hex = text[index] === "%" && /^[\da-f]{2}$/i.test(text.slice(index + 1, index + 3));
    if (hex) result += String.fromCodePoint(Number.parseInt(text.slice(index + 1, index + 3), 16));
    else result += text[index] === "+" ? " " : text[index];
    index += hex ? 3 : 1;
  }
  at.push(text.length);
  return { text: result, at };
}

/**
 * Where the first {@link CUE} in `text` is, the text read as written, with its JSON escapes decoded, percent-decoded,
 * and both; `Infinity` when there is none.
 */
function firstCue(text: string): number {
  const json = decoded(text);
  const both = json && percentDecoded(json.text);
  const readings = [{ text, at: [] as number[] }, json, percentDecoded(text), both && { text: both.text, at: both.at.map((at) => json.at[at]!) }];
  let first = Infinity;
  for (const reading of readings) {
    const found = reading ? reading.text.search(CUE) : -1;
    if (found !== -1) first = Math.min(first, reading!.at[found] ?? found);
  }
  return first;
}

/** `found` in order and not overlapping: overlapping ones are joined into one, `[REDACTED]` unless they agree. */
function mergeMasks(found: Mask[]): Mask[] {
  found.sort((a, b) => a.start - b.start);
  const masks: Mask[] = [];
  for (const mask of found) {
    const last = masks.at(-1);
    if (last && mask.start < last.end) {
      if (mask.replacement !== last.replacement) last.replacement = REDACTED;
      last.end = Math.max(last.end, mask.end);
      last.cause = Math.min(last.cause, mask.cause);
    } else {
      masks.push({ ...mask });
    }
  }
  return masks;
}

/** `text` with `masks` replaced. */
function applyMasks(text: string, masks: readonly Mask[]): string {
  let result = "";
  let copied = 0;
  for (const mask of masks) {
    result += text.slice(copied, mask.start) + mask.replacement;
    copied = mask.end;
  }
  return result + text.slice(copied);
}

/**
 * `text` with the credentials it spells out replaced by {@link REDACTED}. Text that is JSON (as catchfn writes a
 * rejection reason that is not an `Error` into the message) is redacted member by member.
 */
export function redactText(text: string): string {
  const json = parsedJson(text);
  return json === undefined ? applyMasks(text, masksIn(text)) : JSON.stringify(redactValue(json));
}

/** `text` parsed, when it is a JSON object or array. */
function parsedJson(text: string): SerializedValue | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text) as SerializedValue;
  } catch {
    return undefined; // Not JSON after all: redacted as text.
  }
}

/** How an argument reads in the message a console call prints, for finding the names before it. */
function rendered(arg: SerializedValue): string {
  return typeof arg === "string" ? arg : arg === null || typeof arg !== "object" ? String(arg) : STAND_IN;
}

/** A part of a console call's format string: where it is in the format and in the message the call prints. */
interface FormatPart {
  message: [number, number];
  format: [number, number];
  /** Literal text, printed as written; otherwise a placeholder or `%%`. */
  literal: boolean;
}

/**
 * The format string redacted on its own and with every mask of the printed message that reaches its literal text,
 * mapped back onto it (`console.log("Bearer %s…", value)`). JSON text with placeholders that such a mask reaches is
 * masked whole. The masks are in order and apart, so the parts are swept once.
 */
function redactFormat(format: string, parts: readonly FormatPart[], masks: readonly Mask[]): string {
  const mapped: Mask[] = [];
  let first = 0;
  for (const mask of masks) {
    while (first < parts.length && parts[first]!.message[1] <= mask.start) first += 1;
    let last = first;
    let reaches = false;
    for (let index = first; index < parts.length && parts[index]!.message[0] < mask.end; index += 1) {
      if (parts[index]!.literal && parts[index]!.message[1] > mask.start) reaches = true;
      last = index;
    }
    if (!reaches) continue;
    // A position inside literal text maps exactly; one inside a placeholder's value, to the placeholder's start or end.
    const [from, to] = [parts[first]!, parts[last]!];
    mapped.push({
      ...mask,
      start: from.format[0] + (from.literal ? mask.start - from.message[0] : 0),
      end: to.literal ? to.format[0] + Math.min(mask.end, to.message[1]) - to.message[0] : to.format[1],
    });
  }
  const json = parsedJson(format);
  if (json !== undefined) return mapped.length && parts.some((part) => !part.literal) ? REDACTED : JSON.stringify(redactValue(json));
  return applyMasks(format, mergeMasks([...masksIn(format), ...mapped]));
}

/** The message a console call prints, and where each argument is in it. */
interface Printed {
  message: string;
  /** The message with each argument in it written as one {@link STAND_IN}: the format's own text around them. */
  skeleton: string;
  /** Where each argument other than the format starts and ends in the message, and where it is in the skeleton. */
  places: Map<number, [number, number, number]>;
  parts: FormatPart[];
  /** Where the first {@link SPECIFIER} in the format's text is in the message, or `Infinity`. */
  specifier: number;
}

/**
 * The message a console call prints: the format's placeholders filled in as Chromium fills them (any other `%` letter is
 * printed as written, and a `%c` argument is CSS, not printed), and the other arguments after it.
 */
function printed(args: readonly SerializedValue[]): Printed {
  const result: Printed = { message: "", skeleton: "", places: new Map(), parts: [], specifier: Infinity };
  const add = (text: string, format: [number, number], literal: boolean): void => {
    const specifier = literal && result.specifier === Infinity ? text.search(SPECIFIER) : -1;
    if (specifier !== -1) result.specifier = result.message.length + specifier;
    result.parts.push({ message: [result.message.length, result.message.length + text.length], format, literal });
    result.message += text;
    result.skeleton += literal || text === "%" ? text : STAND_IN;
  };
  const place = (index: number, text: string): void =>
    void result.places.set(index, [result.message.length, result.message.length + text.length, result.skeleton.length]);
  let taken = 0;
  const format = args[0];
  if (typeof format === "string") {
    taken = 1;
    let copied = 0;
    for (const placeholder of format.matchAll(PLACEHOLDER)) {
      const [written] = placeholder;
      if (written !== "%%" && taken >= args.length) break;
      add(format.slice(copied, placeholder.index), [copied, placeholder.index], true);
      copied = placeholder.index + written.length;
      const text = written === "%%" ? "%" : written === "%c" ? "" : rendered(args[taken]!);
      if (written !== "%%") place(taken, text);
      add(text, [placeholder.index, copied], false);
      if (written !== "%%") taken += 1;
    }
    add(format.slice(copied), [copied, format.length], true);
  }
  for (let index = taken; index < args.length; index += 1) {
    if (result.message) {
      result.message += " ";
      result.skeleton += " ";
    }
    place(index, rendered(args[index]!));
    result.message += rendered(args[index]!);
    result.skeleton += STAND_IN;
  }
  return result;
}

/**
 * Console arguments, each redacted at least as {@link redactValue} redacts it alone, and also as part of the message
 * they print. Where that message names a credential (a sensitive name, an HTTP auth scheme, URL user info or a `key`
 * parameter, read as written, JSON-decoded and percent-decoded, in the message or in the format's own text around the
 * arguments), every argument printed after it is masked whole, whatever the format's text says it is
 * (`console.log("Authorization: Bearer %s", value)`, `console.log("token:", value)`, `console.log("token: %j", value)`).
 * When there is such a cue, so is every argument after a `%` letter Chromium prints as written
 * (`console.log("%j %s Authorization: %s", a, b)`). So is an argument that a masked part of the message runs into from
 * outside it, or out of (`console.log("%s@example.test", url)`, a card number split across arguments). The format's
 * text keeps the masks of the message that reach it.
 */
function redactArgs(args: readonly SerializedValue[]): SerializedValue[] {
  const { message, skeleton, places, parts, specifier } = printed(args);
  const masks = masksIn(message);
  let cue = firstCue(message);
  for (const mask of masks) if (mask.replacement !== CARD_MASK) cue = Math.min(cue, mask.cause);
  const formatCue = firstCue(skeleton);
  // With a cue anywhere, an argument after a `%` letter that may have taken one may be the one the cue names.
  if (cue !== Infinity || formatCue !== Infinity) cue = Math.min(cue, specifier);
  const reached = reachedArgs(places, masks);
  return args.map((arg, index) => {
    const place = places.get(index);
    if (!place) return redactFormat(args[0] as string, parts, masks);
    // An argument printed with no width (`%c`, an empty string) at the cue's own place is after it too.
    const after = place[0] > cue || (place[0] === cue && place[1] === cue);
    return reached.has(index) || after || place[2] > formatCue ? REDACTED : redactValue(arg);
  });
}

/**
 * The arguments that a mask of the message reaches from outside them, or runs out of. The arguments and the masks are
 * both in order, so the masks are swept once.
 */
function reachedArgs(places: Printed["places"], masks: readonly Mask[]): Set<number> {
  const reached = new Set<number>();
  let next = 0;
  for (const [index, [from, to]] of places) {
    while (next < masks.length && masks[next]!.end < from) next += 1;
    for (let at = next; at < masks.length && (masks[at]!.start < to || masks[at]!.start === from); at += 1) {
      const mask = masks[at]!;
      if ((mask.start === from || mask.end > from) && (mask.cause < from || mask.end > to)) reached.add(index);
    }
  }
  return reached;
}

/** `value` with every member under a sensitive name replaced, and every string passed through {@link redactText}. */
export function redactValue(value: SerializedValue): SerializedValue {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redactValue);
  const result: Record<string, SerializedValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      value: SENSITIVE_NAME.test(key) ? REDACTED : redactValue(entry),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

/**
 * `event` as the bar sends it. catchfn records console arguments and error details as the page gave them, so they are
 * redacted here: object members under a sensitive name, and credentials written out in text. Network and WebSocket
 * events already carry catchfn's redaction (URLs and headers), and no bodies or payloads.
 */
export function redactEvent(event: EvidenceEvent): EvidenceEvent {
  try {
    return redactedEvent(event);
  } catch {
    // Text it cannot redact (JSON nested deeper than the stack allows) is masked whole, and the attachment kept.
    if (event.kind === "console") return { ...event, args: event.args.map(() => REDACTED) };
    if (event.kind !== "error") return event;
    const masked = { ...event, message: REDACTED };
    if (event.name !== undefined) masked.name = REDACTED;
    if (event.stack !== undefined) masked.stack = REDACTED;
    if (event.value !== undefined) masked.value = REDACTED;
    return masked;
  }
}

function redactedEvent(event: EvidenceEvent): EvidenceEvent {
  if (event.kind === "console") return { ...event, args: redactArgs(event.args) };
  if (event.kind !== "error") return event;
  const redacted = { ...event, message: redactText(event.message) };
  if (event.name !== undefined) redacted.name = redactText(event.name);
  if (event.stack !== undefined) redacted.stack = redactText(event.stack);
  if (event.value !== undefined) redacted.value = redactValue(event.value);
  return redacted;
}
