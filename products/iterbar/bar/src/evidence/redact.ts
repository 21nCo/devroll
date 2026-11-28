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
/** Schemes that are also ordinary words: followed by a plain lowercase word, they are prose (`basic setup`), not a credential. */
const WORD_SCHEME = /^(?:basic|token)$/i;
/**
 * A URL's user info: from the `//` that starts the authority (after a scheme, or on its own) through the authority's
 * last `@`, so a password holding `@` goes too. catchfn's `redactUrl` strips it from network URLs.
 */
const URL_USERINFO = /\/\/[^\s/?#"'<>\\]*@/g;
/** A query or cookie parameter: its name (percent-encoded or not) and its value. */
const PARAMETER = /[?&;]([^=&#;?\s"'<>]+)=([^&#\s"']*)/g;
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
    const [start, end] = SENSITIVE_NAME.test(name) ? valueAt(text, match.index + match[0].length, header) : [0, 0];
    if (end <= start) {
      // Only the name and separator were taken: the value may itself be a sensitive pair (`note: token=…`).
      NAMED.lastIndex = nameEnd;
      continue;
    }
    masks.push({ start, end, replacement: REDACTED });
    NAMED.lastIndex = end;
  }
}

/** Credentials written out with their scheme (`bearer …`), a URL's user info and sensitive parameters, and card numbers. */
function writtenCredentials(text: string, masks: Mask[]): void {
  for (const match of text.matchAll(SCHEME_CREDENTIAL)) {
    const [whole, scheme, value] = match as unknown as [string, string, string];
    if (WORD_SCHEME.test(scheme) && /^[a-z]+$/.test(value)) continue;
    const start = match.index + whole.length - value.length;
    REST_OF_LINE.lastIndex = start;
    const end = /^digest$/i.test(scheme) ? start + REST_OF_LINE.exec(text)![0].length : start + value.length;
    masks.push({ start, end, replacement: REDACTED });
  }
  for (const match of text.matchAll(URL_USERINFO)) {
    masks.push({ start: match.index + 2, end: match.index + match[0].length, replacement: "" });
  }
  for (const match of text.matchAll(PARAMETER)) {
    const [whole, name, value] = match as unknown as [string, string, string];
    let decoded = name;
    try {
      decoded = decodeURIComponent(name.replaceAll("+", " "));
    } catch {
      // Not valid percent-encoding: the name as written.
    }
    if (value && (SENSITIVE_NAME.test(decoded) || /^\s*key\s*$/i.test(decoded))) {
      const end = match.index + whole.length;
      masks.push({ start: end - value.length, end, replacement: REDACTED });
    }
  }
  for (const match of text.matchAll(CARD_NUMBER)) {
    masks.push({ start: match.index, end: match.index + match[0].length, replacement: CARD_MASK });
  }
}

/** The parts of `text` to replace, in order and not overlapping: overlapping ones are joined into one `[REDACTED]`. */
function masksIn(text: string): Mask[] {
  const found: Mask[] = [];
  namedValues(text, found);
  writtenCredentials(text, found);
  found.sort((a, b) => a.start - b.start);
  const masks: Mask[] = [];
  for (const mask of found) {
    const last = masks.at(-1);
    if (last && mask.start < last.end) {
      if (mask.replacement !== last.replacement) last.replacement = REDACTED;
      last.end = Math.max(last.end, mask.end);
    } else {
      masks.push({ ...mask });
    }
  }
  return masks;
}

/** `text` with `masks` (relative to `offset` in the text they were found in) replaced. */
function applyMasks(text: string, masks: readonly Mask[], offset = 0): string {
  let result = "";
  let copied = 0;
  for (const mask of masks) {
    result += text.slice(copied, mask.start - offset) + mask.replacement;
    copied = mask.end - offset;
  }
  return result + text.slice(copied);
}

/**
 * `text` with the credentials it spells out replaced by {@link REDACTED}. Text that is JSON (as catchfn writes a
 * rejection reason that is not an `Error` into the message) is redacted member by member.
 */
export function redactText(text: string): string {
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(redactValue(JSON.parse(text) as SerializedValue));
    } catch {
      // Not JSON after all: redacted as text.
    }
  }
  return applyMasks(text, masksIn(text));
}

/** A part of a console call's format string: literal text, `%%`, or a placeholder and the argument it takes. */
interface FormatPart {
  /** As written in the format string. */
  text: string;
  /** Where it is in the message the call prints. */
  from: number;
  to: number;
  literal: boolean;
}

/** How an argument reads in the message a console call prints, for finding the names before it. */
function rendered(arg: SerializedValue): string {
  return typeof arg === "string" ? arg : arg === null || typeof arg !== "object" ? String(arg) : STAND_IN;
}

/**
 * The format string, its literal text redacted as part of the printed message. A placeholder stays unless a
 * `[REDACTED]` written before it already covers it (`Cookie: sid=%s; theme=dark` reads `Cookie: [REDACTED]`).
 */
function redactFormat(message: string, parts: readonly FormatPart[], masks: readonly Mask[]): string {
  let result = "";
  let written = -1;
  let next = 0;
  for (const part of parts) {
    while (next < masks.length && masks[next]!.end <= part.from) next += 1;
    if (!part.literal) {
      const covered = next < masks.length && masks[next]!.start <= part.from && part.from < masks[next]!.end;
      if (!(covered && next === written)) result += part.text;
      continue;
    }
    for (let at = part.from; at < part.to; ) {
      while (next < masks.length && masks[next]!.end <= at) next += 1;
      const mask = masks[next];
      if (!mask || mask.start >= part.to) {
        result += message.slice(at, part.to);
        break;
      }
      result += message.slice(at, Math.max(at, mask.start));
      if (written !== next) result += mask.replacement;
      written = next;
      at = Math.min(mask.end, part.to);
    }
  }
  return result;
}

/**
 * Console arguments redacted as the message they print: the format's placeholders are filled in and the other
 * arguments follow, each argument's place recorded, and that message is redacted as one text. An argument a masked
 * value reaches into from outside (`console.log("Authorization: Bearer %s", value)`, `console.log("token:", value)`)
 * is masked whole; any other one keeps its text with its own masked parts replaced, or is redacted member by member.
 */
function redactArgs(args: readonly SerializedValue[]): SerializedValue[] {
  let message = "";
  const spans = new Map<number, [number, number]>();
  const parts: FormatPart[] = [];
  const add = (text: string, written: string, literal: boolean): void => {
    parts.push({ text: written, from: message.length, to: message.length + text.length, literal });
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
      const literal = format.slice(copied, placeholder.index);
      add(literal, literal, true);
      copied = placeholder.index + written.length;
      if (written === "%%") {
        add("%", written, false);
      } else if (written === "%c") {
        add("", written, false); // Its argument is CSS, not printed: redacted on its own.
        taken += 1;
      } else {
        spans.set(taken, [message.length, message.length + rendered(args[taken]!).length]);
        add(rendered(args[taken]!), written, false);
        taken += 1;
      }
    }
    add(format.slice(copied), format.slice(copied), true);
  }
  for (let index = taken; index < args.length; index += 1) {
    if (message) message += " ";
    spans.set(index, [message.length, message.length + rendered(args[index]!).length]);
    message += rendered(args[index]!);
  }

  const masks = masksIn(message);
  return args.map((arg, index) => {
    if (index === 0 && typeof format === "string") return redactFormat(message, parts, masks);
    const span = spans.get(index);
    if (!span) return redactValue(arg);
    const [from, to] = span;
    // An empty argument counts as reached when a mask runs through or starts at its place.
    const inside = masks.filter((mask) => mask.end > from && (mask.start < to || mask.start === from));
    if (!inside.length) return redactValue(arg);
    if (typeof arg !== "string" || inside.some((mask) => mask.start < from || mask.end > to)) return REDACTED;
    return applyMasks(arg, inside, from);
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
  if (event.kind === "console") return { ...event, args: redactArgs(event.args) };
  if (event.kind !== "error") return event;
  const redacted = { ...event, message: redactText(event.message) };
  if (event.name !== undefined) redacted.name = redactText(event.name);
  if (event.stack !== undefined) redacted.stack = redactText(event.stack);
  if (event.value !== undefined) redacted.value = redactValue(event.value);
  return redacted;
}
