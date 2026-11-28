import type { EvidenceEvent, SerializedValue } from "catchfn";

/** What a sensitive value is replaced with, as catchfn writes it. */
export const REDACTED = "[REDACTED]";

/**
 * Names whose value is a credential or personal data: catchfn's own sensitive key patterns (those its `redactObject`
 * uses, with `api key` and `access key` also spelled with a space), plus cookies and sessions.
 */
const SENSITIVE_NAME =
  /password|passwd|pwd|secret|token|api[\s_-]?key|access[\s_-]?key|auth|credit[_-]?card|card[_-]?number|cvv|ssn|social[_-]?security|cookie|session/i;
/** Header names whose whole value, to the end of the line, is a credential (`Authorization: Basic …`, a cookie list). */
const HEADER_NAME = /^(?:proxy-)?authorization$|^(?:set-)?cookie$/i;

/**
 * A name and the separator after it (`name=`, `name: `, `"name": `), starting at the beginning of a word. Each word is
 * tried once, so the scan stays linear however long a logged word is.
 */
const NAMED = /(^|[^\w-])((?:api|access)[ \t]+key|[\w-]+)(["']?[ \t]*[:=][ \t]*)/g;
/** A quoted value (escaped quotes included, to the end of the text when it never closes). */
const QUOTED = /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?/y;
/** A bare value: to the end of the line or the next pair separator, however many words it has. */
const BARE = /[^\r\n,;&"'}\]]+/y;
/** The rest of the line, for a header's value. */
const REST_OF_LINE = /[^\r\n]+/y;
/** An HTTP credential written out without its header name: `Bearer <token>` or `Basic <credentials>`, as HTTP spells them. */
const SCHEME_CREDENTIAL = /\b(Bearer|Basic)([ \t]+)[\w.~+/-]+=*/g;
/** The user info before a URL's host (a user name and password, then `@`), which catchfn's `redactUrl` strips. */
const URL_USERINFO = /\b((?:https?|wss?|ftp):\/\/)[^\s/?#@"'<>]+@/gi;
/** A URL's `key` parameter, one of catchfn's `redactUrl` sensitive parameters that is no sensitive name on its own. */
const URL_KEY_PARAMETER = /([?&;]key=)[^&#\s"']*/gi;
/** A sensitive name's separator at the end of a text (`token:`, `Authorization: `): its value comes next. */
const NAME_AT_END = /((?:api|access)[ \t]+key|[\w-]+)["']?[ \t]*[:=][ \t]*$/;
/** A console format placeholder, each but `%%` taking the next argument. */
const PLACEHOLDER = /%[sdifoOjc%]/g;
/** Card numbers, which catchfn's `redactString` masks too. */
const CARD_NUMBER = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;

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

/** The value at `start` after a sensitive name: a header's whole line, or one quoted, bracketed or bare value. */
function valueAt(text: string, start: number, header: boolean): string {
  const first = text[start];
  if (!header && (first === "[" || first === "{")) return text.slice(start, bracketedEnd(text, start));
  const pattern = header ? REST_OF_LINE : first === '"' || first === "'" ? QUOTED : BARE;
  pattern.lastIndex = start;
  return pattern.exec(text)?.[0] ?? "";
}

/** {@link REDACTED} in place of `value`, keeping the quotes around a quoted value. */
function mask(value: string): string {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return REDACTED;
  return value.length > 1 && value.endsWith(quote) ? `${quote}${REDACTED}${quote}` : `${quote}${REDACTED}`;
}

/** `text` with the value after each sensitive name replaced. */
function redactNamedValues(text: string): string {
  let result = "";
  let copied = 0;
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(text); match; match = NAMED.exec(text)) {
    const name = match[2]!;
    if (!SENSITIVE_NAME.test(name)) {
      // Only the name and separator were taken: the value may itself be a sensitive pair (`note: token=…`).
      NAMED.lastIndex = match.index + match[1]!.length + name.length;
      continue;
    }
    const start = match.index + match[0].length;
    // An unquoted header name starts a header line (`Cookie: "a"; b=c`); a quoted one is a JSON member.
    const header = HEADER_NAME.test(name) && !/^["']/.test(match[3]!) && !/["']/.test(match[1]!);
    const value = valueAt(text, start, header);
    // A format placeholder is no value: the argument it takes is masked instead (redactArgs).
    if (!value || /^%[sdifoOjc]\s*$/.test(value)) continue;
    result += text.slice(copied, start) + (header ? REDACTED : mask(value));
    copied = start + value.length;
    NAMED.lastIndex = copied;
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
  const masked = text
    .replace(SCHEME_CREDENTIAL, `$1$2${REDACTED}`)
    .replace(URL_USERINFO, "$1")
    .replace(URL_KEY_PARAMETER, `$1${REDACTED}`);
  return redactNamedValues(masked).replace(CARD_NUMBER, "XXXX-XXXX-XXXX-XXXX");
}

/** Whether `text` ends with a sensitive name and its separator. Only its end is read, so the cost is bounded. */
function namesNext(text: string): boolean {
  const name = NAME_AT_END.exec(text.slice(-80))?.[1];
  return name !== undefined && SENSITIVE_NAME.test(name);
}

/**
 * Console arguments with each redacted, and an argument whose sensitive name is in another one masked whole: the one
 * after a text that ends with the name (`console.log("token:", value)`), or the one a format placeholder right after
 * the name takes (`console.log("Authorization: %s", value)`).
 */
function redactArgs(args: readonly SerializedValue[]): SerializedValue[] {
  const named = new Set<number>();
  const format = args[0];
  if (typeof format === "string") {
    let taken = 1;
    for (const placeholder of format.matchAll(PLACEHOLDER)) {
      if (placeholder[0] === "%%") continue;
      if (namesNext(format.slice(Math.max(0, placeholder.index - 80), placeholder.index))) named.add(taken);
      taken += 1;
    }
  }
  args.forEach((arg, index) => {
    if (typeof arg === "string" && namesNext(arg)) named.add(index + 1);
  });
  return args.map((arg, index) => (named.has(index) ? REDACTED : redactValue(arg)));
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
