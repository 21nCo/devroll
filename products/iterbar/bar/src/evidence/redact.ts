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
 * A name and the separator after it (`name=`, `name: `, `"name": `, or `\"name\":` in JSON escaped at any level),
 * starting at the beginning of a word. Each word is tried once, so the scan stays linear however long a logged word is.
 */
const NAMED = /(^|[^\w-])((?:api|access)[ \t]+key|[\w-]+)((?:\\*["'])?[ \t]*[:=][ \t]*)/g;
/** The opening quote of a quoted value, escaped at any level (`"`, `\"`, `\\\"`). */
const QUOTE_START = /\\*["']/y;
/** A bare value: to the end of the line or the next pair separator, however many words it has. */
const BARE = /[^\r\n,;&"'}\]]+/y;
/** The rest of the line, for a header's value. */
const REST_OF_LINE = /[^\r\n]*/y;
/**
 * An HTTP credential written out without its header name, the scheme in any case: `Bearer <token>`, `Basic <credentials>`,
 * `Digest <parameters>` (to the end of the line), `Negotiate <token>` or `Token <token>`.
 */
const SCHEME_CREDENTIAL = /\b(bearer|basic|digest|negotiate|token)[ \t]+([\w.~+/-]+=*)/gi;
/**
 * Schemes that are also ordinary words: written in lowercase and followed by a plain lowercase word they are prose
 * (`basic setup`), unless that word is Basic credentials (base64 of `user:password`).
 */
const WORD_SCHEME = /^(?:basic|token)$/i;
/**
 * A URL's user info: from the `//` that starts the authority (after a scheme, or on its own) through the authority's
 * last `@`, so a password holding `@` goes too. catchfn's `redactUrl` strips it from network URLs.
 */
const URL_USERINFO = /\/\/[^\s/?#"'<>\\]*@/g;
/** A query or cookie parameter's name (percent-encoded or not) and `=`; its value follows. */
const PARAMETER = /[?&;]([^=&#;?\s"'<>]+)=/g;
/** A sensitive parameter's value, to the next `&` (a `;` is part of it, as `URLSearchParams` reads it). */
const PARAMETER_VALUE = /[^&#\s"']*/y;
/** A console format placeholder. */
const PLACEHOLDER = /%[sdifoOjc%]/g;
/** Card numbers, which catchfn's `redactString` masks too. */
const CARD_NUMBER = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
/** What stands in a console message for an argument that is not a string (an object, an array): one opaque character. */
const STAND_IN = "";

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

/** The value at `start` after a sensitive name: a header's whole line, or one bracketed, quoted (inside its quotes) or bare value. */
function valueAt(text: string, start: number, header: boolean): [number, number] {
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

/** The value after each sensitive name in `text`. */
function namedValues(text: string, masks: Mask[]): void {
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(text); match; match = NAMED.exec(text)) {
    const name = match[2]!;
    const nameEnd = match.index + match[1]!.length + name.length;
    // An unquoted header name starts a header line (`Cookie: "a"; b=c`); a quoted one is a JSON member.
    const header = HEADER_NAME.test(name) && !/["']/.test(match[3]!) && !/["']/.test(match[1]!);
    // A quoted member name is judged whole (`"session.id":`), escaped or not; the last word is all an unquoted one has.
    const quote = /["']/.exec(match[3]!)?.[0];
    const before = quote ? text.slice(Math.max(0, nameEnd - 200), nameEnd - name.length) : "";
    const open = quote && !/[\r\n]/.test(before.slice(before.lastIndexOf(quote))) ? before.lastIndexOf(quote) : -1;
    const cause = open === -1 ? nameEnd - name.length : nameEnd - name.length - before.length + open + 1;
    // A JSON escape in the name (`"pass\u0077ord"`) is read as the character it stands for.
    const key = text.slice(cause, nameEnd).replace(/\\+u([\da-f]{4})/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));
    const sensitive = SENSITIVE_NAME.test(key);
    const [start, end] = sensitive ? valueAt(text, match.index + match[0].length, header) : [0, 0];
    if (end <= start || /^%[sdifoOjc]$/.test(text.slice(start, end))) {
      // No value here (or a format placeholder, whose argument is masked instead): an empty mask still marks the
      // argument that starts at this place as named. The value may itself be a sensitive pair (`note: token=…`).
      if (sensitive) masks.push({ start, end: start, replacement: "", cause });
      NAMED.lastIndex = nameEnd;
      continue;
    }
    masks.push({ start, end, replacement: REDACTED, cause });
    NAMED.lastIndex = end;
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
    REST_OF_LINE.lastIndex = start;
    // A Digest line is masked to its end once, so a repeated scheme on it is not scanned again.
    const end = /^digest$/i.test(scheme) ? (lineMasked = start + REST_OF_LINE.exec(text)![0].length) : start + value.length;
    masks.push({ start, end, replacement: REDACTED, cause: match.index });
  }
  for (const match of text.matchAll(URL_USERINFO)) {
    masks.push({ start: match.index + 2, end: match.index + match[0].length, replacement: "", cause: match.index });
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
      if (end > start) masks.push({ start, end, replacement: REDACTED, cause: match.index });
      PARAMETER.lastIndex = end;
    }
  }
  for (const match of text.matchAll(CARD_NUMBER)) {
    masks.push({ start: match.index, end: match.index + match[0].length, replacement: CARD_MASK, cause: match.index });
  }
}

/** The parts of `text` to replace, in order and not overlapping: overlapping ones are joined into one `[REDACTED]`. */
function masksIn(text: string): Mask[] {
  const found: Mask[] = [];
  namedValues(text, found);
  writtenCredentials(text, found);
  return mergeMasks(found);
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

/**
 * Console arguments, each redacted at least as {@link redactValue} redacts it alone, and also as part of the message
 * they print: the format's placeholders are filled in and the other arguments follow, each argument's place recorded,
 * and that message is scanned as one text. An argument that a sensitive name, header or scheme outside it reaches
 * (`console.log("Authorization: Bearer %s", value)`, `console.log("token:", value)`), or that a masked value runs out
 * of, is masked whole; the format's text keeps the masks that reach it.
 */
function redactArgs(args: readonly SerializedValue[]): SerializedValue[] {
  let message = "";
  const spans = new Map<number, [number, number]>();
  const parts: FormatPart[] = [];
  const add = (text: string, format: [number, number], literal: boolean): void => {
    parts.push({ message: [message.length, message.length + text.length], format, literal });
    message += text;
  };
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
      const at: [number, number] = [placeholder.index, copied];
      if (written === "%%") {
        add("%", at, false);
      } else if (written === "%c") {
        // Its argument is CSS, not printed: redacted on its own, or masked whole when a name before it takes it.
        spans.set(taken, [message.length, message.length]);
        add("", at, false);
        taken += 1;
      } else {
        spans.set(taken, [message.length, message.length + rendered(args[taken]!).length]);
        add(rendered(args[taken]!), at, false);
        taken += 1;
      }
    }
    add(format.slice(copied), [copied, format.length], true);
  }
  for (let index = taken; index < args.length; index += 1) {
    if (message) message += " ";
    spans.set(index, [message.length, message.length + rendered(args[index]!).length]);
    message += rendered(args[index]!);
  }

  const masks = masksIn(message);
  // The arguments a mask from outside reaches. Spans and masks are both in order, so the masks are swept once.
  const reached = new Set<number>();
  let next = 0;
  for (const [index, [from, to]] of spans) {
    while (next < masks.length && masks[next]!.end < from) next += 1;
    for (let at = next; at < masks.length && (masks[at]!.start < to || masks[at]!.start === from); at += 1) {
      const mask = masks[at]!;
      if ((mask.start === from || mask.end > from) && (mask.cause < from || mask.end > to)) reached.add(index);
    }
  }
  return args.map((arg, index) => {
    if (index === 0 && typeof format === "string") return redactFormat(format, parts, masks);
    return reached.has(index) ? REDACTED : redactValue(arg);
  });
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
