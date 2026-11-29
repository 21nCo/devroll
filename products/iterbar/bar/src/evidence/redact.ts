import type { EvidenceEvent, SerializedValue } from "catchfn";

/** What a sensitive value is replaced with, as catchfn writes it. */
export const REDACTED = "[REDACTED]";
/** What a card number is replaced with, as catchfn's `redactString` writes it. */
const CARD_MASK = "XXXX-XXXX-XXXX-XXXX";
const CARD_NUMBER = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;

/**
 * Words naming a credential or personal data: catchfn's sensitive key patterns, plus cookies, sessions and
 * credentials. A name matches as whole words (`authToken`, `api_key`, `Set-Cookie`), never inside a word (`Author`).
 */
const SENSITIVE_WORDS = new Set([
  "password", "passwd", "pwd", "passphrase", "secret", "token", "auth", "authorization", "authorisation", "apikey", "accesskey",
  "credential", "cookie", "session", "sid", "cvv", "ssn", "creditcard", "cardnumber",
]);
/**
 * Sensitive words also read inside a name written with no separator, as catchfn's key patterns read them
 * (`csrftoken`, `tokenexpiry`, `PHPSESSID`, `oauth`, `socialsecuritynumber`).
 */
const COMPOUND_WORDS = [
  "password", "passwd", "passphrase", "pwd", "secret", "token", "apikey", "accesskey", "credential", "cookie", "session",
  "sessid", "cvv", "ssn", "creditcard", "cardnumber", "socialsecurity", "auth",
];
/** What follows a sensitive word in an ordinary word that is not a name (`tokenizer`, `secretary`, `Author`, `classname`). */
const NOT_A_NAME = /tokeni(?:[sz]|(?![a-z]))|secret(?:ar|e[ds]?(?![a-z])|ion)|author(?!i[sz])|ssna/y;
/** Sensitive names written as two words (`api key`, `card_number`, `socialSecurity`). */
const SENSITIVE_PAIRS = new Set(["api key", "access key", "credit card", "card number", "social security"]);
/** The same names with nothing between their words, for a name formed where two printed pieces meet. */
const SPLIT_NAMES = [...SENSITIVE_WORDS, "socialsecurity"];
/** The words of a text: runs of lowercase letters (with a leading capital), capitals, or digits. */
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

/**
 * A URL, or a path standing on its own (`GET /auth/session`, a stack frame's file), whose words are not names. Each
 * part is matched atomically and must end where a path ends, so `/password=…` is still read as a name.
 */
const URL_OR_PATH = /(?<![\w)\]}/.~%+!-])(?:(?:[a-z][a-z\d]{0,31}:)?\/\/(?=([^\s/?#"'<>,{}\\]*))\1(?=((?:\/[\w.~%+!@-]*)*))\2|(?=((?:\/[\w.~%+!@-]*)+))\3)(?=$|[\s?#;"'<>()[\]{}\\,]|:\d)/gi;
/**
 * A URL's user info, within one authority: from slashes that start one (not a path's `//`) to an `@`, never crossing
 * whitespace, `/?#\` or where one quoted member ends and the next begins (`","`, `',owner:`), so a JSON URL and a later
 * email are not read as one. Quotes, commas and brackets inside a password are read, as a URL parser reads them.
 */
const URL_USERINFO = /(?<![\w.~%+!/-])\/{2,}(?:(?!["'`]\s*(?:[}\]]|,\s*(?:["'`]|[a-z_$][\w$]*\s*:)))[^\s/?#\\])*@/i;
/** A `key` query parameter, `+` or spaces around the name too (other sensitive parameter names are sensitive words). */
const KEY_PARAMETER = /[?&;][+\s]*key[+\s]*=/i;
const BEARER = /\bbearer\b/i;
/**
 * `Basic` and the value after it (read ahead, so `basic Basic <value>` reads both): a cue when the value is base64 or
 * base64url of `user:password`, or holds a `%`, or is a token rather than a word (`basic setup`).
 */
const BASIC = /\bbasic[ \t]+(?=([^\s"',;)}\]]+))/gi;
/**
 * `Digest` and `Negotiate`. A Negotiate token is always a cue, and a capitalised scheme alone; a lowercase `digest`
 * before a plain lowercase word is prose (`sha digest of`), since Digest credentials are `name=value` pairs.
 */
const WORD_SCHEME = /\b(digest|negotiate)\b(?=((?:[ \t]+\S+)?))/gi;
/** A stack frame line, in V8 (`    at f (url:1:2)`) or Firefox and Safari (`f@url:1:2`) form. */
const STACK_FRAME = /^\s+at\s|^[^\s@]*@\S+:\d+:\d+$/;
/** A `%` that does not start a percent escape: a format specifier, so a path holding one is printed text. */
const SPECIFIER = /%(?![\da-f]{2})/i;
/** A `%` and the character after it, as a console format string may hold one. */
const PERCENT_PAIR = /%[\s\S]?/g;
/** How many levels of JSON escaping and percent-encoding are read; text still changing after them is a cue. */
const DECODE_LEVELS = 16;
/** Stands for an argument that is not text where the arguments are joined. */
const NOT_TEXT = "\u0000";

const JSON_ESCAPE = /\\(?:u([\da-fA-F]{4})|([\s\S]))/g;
const JSON_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** `text` with one level of JSON escapes decoded (`p`, `\"`, `\\`, `\n`). */
function jsonUnescaped(text: string): string {
  if (!text.includes("\\")) return text;
  return text.replace(JSON_ESCAPE, (_, code: string | undefined, char: string) =>
    code === undefined ? JSON_ESCAPES[char] ?? char : String.fromCodePoint(Number.parseInt(code, 16)));
}

/** `text` with each valid percent escape decoded on its own, so a malformed one elsewhere does not hide the rest. */
function percentDecoded(text: string): string {
  if (!text.includes("%")) return text;
  return text.replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));
}

/** Every reading of `text`: as written, then with JSON escapes and percent-encoding decoded, level by level. */
function readings(text: string): string[] | undefined {
  const found = [text];
  for (let level = 0; level < DECODE_LEVELS; level += 1) {
    const next = percentDecoded(jsonUnescaped(found.at(-1)!));
    if (next === found.at(-1)) return found;
    found.push(next);
  }
  return undefined; // Encoded deeper than it is read: treated as a cue.
}

/** `text` with its URLs and paths left out, except a path a format specifier prints into (`/token/%s`). */
function outsidePaths(text: string): string {
  return text.replace(URL_OR_PATH, (path) => (SPECIFIER.test(path) ? path : " "));
}

/** Whether `text` names a sensitive value with whole words, outside URLs and paths unless `withPaths` (a key). */
function namesSensitive(text: string, withPaths = false): boolean {
  const words = (withPaths ? text : outsidePaths(text)).match(WORD)?.map((word) => word.toLowerCase()) ?? [];
  return words.some((word, index) =>
    sensitiveWord(word) || (word.endsWith("s") && sensitiveWord(word.slice(0, -1)))
    || (index > 0 && SENSITIVE_PAIRS.has(`${words[index - 1]} ${word}`)));
}

/** Whether one lowercase word is a sensitive name, alone or in a compound (`csrftoken`, `sessionid`). */
function sensitiveWord(word: string): boolean {
  if (SENSITIVE_WORDS.has(word)) return true;
  return COMPOUND_WORDS.some((name) => {
    for (let at = word.indexOf(name); at !== -1; at = word.indexOf(name, at + 1)) {
      NOT_A_NAME.lastIndex = at;
      if (!NOT_A_NAME.test(word)) return true;
    }
    return false;
  });
}

/** Whether `value` starts with base64 or base64url (padded or not) of a `user:password` pair. */
function basicCredentials(value: string): boolean {
  const encoded = /^[\w+/-]*/.exec(value)![0].replace(/-/g, "+").replace(/_/g, "/");
  try {
    return atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")).includes(":");
  } catch {
    return false;
  }
}

/** Whether one reading of a text holds a credential cue. */
function readingCue(text: string): boolean {
  if (URL_USERINFO.test(text) || KEY_PARAMETER.test(text)) return true;
  // Names and schemes count outside URLs and paths (`/src/Bearer.js`).
  const prose = outsidePaths(text);
  if (namesSensitive(prose, true) || BEARER.test(prose)) return true;
  for (const [, value] of prose.matchAll(BASIC)) {
    if (value!.includes("%") || basicCredentials(value!) || (/[\d+/=_-]/.test(value!) && /[a-z\d]/i.test(value!))) return true;
  }
  for (const [, scheme, after] of prose.matchAll(WORD_SCHEME)) {
    const value = after!.trim();
    const lowercase = scheme === scheme!.toLowerCase();
    if (!lowercase || (value !== "" && (scheme!.toLowerCase() === "negotiate" || !/^[a-z]+$/.test(value)))) return true;
  }
  return false;
}

/** How many card numbers `text` holds. */
function cardCount(text: string): number {
  return text.match(CARD_NUMBER)?.length ?? 0;
}

/** Whether `text` holds a credential cue, or a card number only escapes or percent-encoding form, in any reading. */
export function textCue(text: string): boolean {
  const found = readings(text);
  if (found === undefined) return true;
  const cards = cardCount(text);
  return found.some((reading, level) => readingCue(reading) || (level > 0 && cardCount(reading) > cards));
}

/** Whether an object key names a sensitive value, so its member is replaced whole; a path-like key is read too. */
function sensitiveKey(key: string): boolean {
  return readings(key)?.some((reading) => namesSensitive(reading, true)) ?? true;
}

/** Whether a string in `value` holds a cue; a member under a sensitive key is not read, since it is replaced. */
function valueCue(value: SerializedValue): boolean {
  if (typeof value === "string") return textCue(value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(valueCue);
  return Object.entries(value).some(([key, entry]) => !sensitiveKey(key) && (textCue(key) || valueCue(entry)));
}

/** Text printed from several pieces, and the positions where one piece ends and the next begins. */
interface Joined {
  text: string;
  seams: number[];
}

/**
 * The pieces joined with each `%` pair dropped (`pass%_word`): the format first, then the other arguments, a space
 * between them as Chromium prints them.
 */
function droppedView(pieces: readonly string[]): Joined {
  const view: Joined = { text: "", seams: [] };
  for (const [index, piece] of pieces.entries()) {
    if (index > 0) view.text += " ";
    let last = 0;
    for (const match of piece.matchAll(PERCENT_PAIR)) {
      view.text += piece.slice(last, match.index);
      view.seams.push(view.text.length);
      last = match.index + match[0].length;
    }
    view.text += piece.slice(last);
    view.seams.push(view.text.length);
  }
  return view;
}

/**
 * The pieces joined with each `%` pair of the format replaced by the next argument, whatever its letter, and the
 * arguments left over after it, a space before each.
 */
function substitutedView(pieces: readonly string[]): Joined {
  const view: Joined = { text: "", seams: [] };
  const format = pieces[0] ?? "";
  let next = 1;
  let last = 0;
  for (const match of format.matchAll(PERCENT_PAIR)) {
    view.text += format.slice(last, match.index);
    view.seams.push(view.text.length);
    view.text += pieces[next] ?? "";
    view.seams.push(view.text.length);
    next += 1;
    last = match.index + match[0].length;
  }
  view.text += format.slice(last) + pieces.slice(next).map((piece) => ` ${piece}`).join("");
  return view;
}

/** Whether any of the `found` spans, in ascending order, has a seam strictly inside it. */
function crossesSeam(seams: readonly number[], found: Iterable<[start: number, end: number]>): boolean {
  let seam = 0;
  for (const [start, end] of found) {
    while (seam < seams.length && seams[seam]! <= start) seam += 1;
    if (seam < seams.length && seams[seam]! < end) return true;
  }
  return false;
}

/** Each place `name` occurs in `text`, overlapping ones too, except inside an ordinary word (`Au%_thor`). */
function* occurrences(text: string, name: string): Generator<[number, number]> {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    NOT_A_NAME.lastIndex = at;
    if (!NOT_A_NAME.test(text)) yield [at, at + name.length];
  }
}

/**
 * The pieces as Chromium prints them: `%s %d %i %f %o %O` take the next argument, `%c` takes one and prints nothing,
 * `%%` prints `%`, any other `%` pair is printed as written, and the arguments left over follow, a space before each.
 */
function chromiumView(pieces: readonly string[]): Joined {
  const view: Joined = { text: "", seams: [] };
  const format = pieces[0] ?? "";
  let next = 1;
  let last = 0;
  for (const match of format.matchAll(PERCENT_PAIR)) {
    const letter = match[0].slice(1);
    if (!/^[sdifoOc%]$/.test(letter)) continue;
    view.text += format.slice(last, match.index);
    view.seams.push(view.text.length);
    if (letter === "%") view.text += "%";
    else if (next >= pieces.length) view.text += match[0];
    else {
      if (letter !== "c") view.text += pieces[next];
      next += 1;
    }
    view.seams.push(view.text.length);
    last = match.index + match[0].length;
  }
  view.text += format.slice(last) + pieces.slice(next).map((piece) => ` ${piece}`).join("");
  return view;
}

/**
 * Whether a credential cue or a card number is formed where printed pieces meet (`Bear%s` and `er`, `?%s` and
 * `key=`): as Chromium prints them, and in the other orders a console call may print them, so nothing depends on
 * which `%` pairs take an argument.
 */
function joinedCue(args: readonly SerializedValue[]): boolean {
  const pieces = args.map((arg) => (typeof arg === "string" ? arg : typeof arg === "number" ? String(arg) : NOT_TEXT));
  return [chromiumView(pieces), droppedView(pieces), substitutedView(pieces)].some(({ text, seams }) => {
    if (textCue(text)) return true;
    // A card number printed in pieces goes with the event, since no one piece holds it.
    const cards = Array.from(text.matchAll(CARD_NUMBER), (match): [number, number] => [match.index, match.index + match[0].length]);
    if (crossesSeam(seams, cards)) return true;
    // ASCII only, so every seam keeps its position.
    const lower = text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
    return SPLIT_NAMES.some((name) => crossesSeam(seams, occurrences(lower, name)));
  });
}

/** `text` with card numbers masked, as catchfn's `redactString` does. */
function cardMasked(text: string): string {
  return text.replace(CARD_NUMBER, CARD_MASK);
}

/** `value` with each member under a sensitive key replaced whole and card numbers masked; otherwise as it was. */
function structural(value: SerializedValue): SerializedValue {
  if (typeof value === "string") return cardMasked(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(structural);
  const result: Record<string, SerializedValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      value: sensitiveKey(key) ? REDACTED : structural(entry),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

/**
 * A stack with each frame line that holds a cue replaced whole, and card numbers masked in the others. When the error
 * holds a cue (`masked`), every line that is not a frame is replaced too, and so is each line the stack copies from
 * the message (`message`), even one written like a frame.
 */
function redactedStack(stack: string, masked: boolean, message = ""): string {
  // Masked first, so a card number written across lines (`4111 1111\n1111 1111`) is found.
  const lines = cardMasked(stack);
  const copied = cardMasked(message);
  const at = masked && copied !== "" ? lines.indexOf(copied) : -1;
  const messageLines = at === -1 ? 0 : lines.slice(0, at + copied.length).split("\n").length;
  return lines.split("\n").map((line, index) => {
    if (index < messageLines || !STACK_FRAME.test(line)) return masked ? REDACTED : cardMasked(line);
    return textCue(line) ? REDACTED : cardMasked(line);
  }).join("\n");
}

/**
 * `event` as the bar sends it. catchfn records console arguments and error details as the page gave them, so the
 * decision is made here, per event: a console event in which any string holds a credential cue (a sensitive name,
 * an auth scheme, URL user info or a `key` parameter, read at every level of JSON escaping and percent-encoding, or
 * formed where its arguments meet) has every argument replaced whole; an error event with a cue has its message,
 * name and value replaced, and keeps only the stack frames that hold none. Otherwise only members under a sensitive
 * key are replaced and card numbers masked. Network and WebSocket events already carry catchfn's redaction.
 */
export function redactEvent(event: EvidenceEvent): EvidenceEvent {
  try {
    return redactedEvent(event);
  } catch {
    // Values it cannot read (nested deeper than the stack allows) are masked whole, and the attachment kept.
    return maskedEvent(event);
  }
}

function redactedEvent(event: EvidenceEvent): EvidenceEvent {
  if (event.kind === "console") {
    return event.args.some(valueCue) || joinedCue(event.args) ? maskedEvent(event) : { ...event, args: event.args.map(structural) };
  }
  if (event.kind !== "error") return event;
  const frameless = event.stack?.split("\n").filter((line) => !STACK_FRAME.test(line)) ?? [];
  const cue = textCue(event.message) || (event.name !== undefined && textCue(event.name))
    || (event.value !== undefined && valueCue(event.value)) || frameless.some(textCue);
  if (cue) return maskedEvent(event);
  const redacted = { ...event, message: cardMasked(event.message) };
  if (event.name !== undefined) redacted.name = cardMasked(event.name);
  if (event.stack !== undefined) redacted.stack = redactedStack(event.stack, false);
  if (event.value !== undefined) redacted.value = structural(event.value);
  return redacted;
}

/** `event` with every console argument, or the error's message, name and value, replaced whole. */
function maskedEvent(event: EvidenceEvent): EvidenceEvent {
  if (event.kind === "console") return { ...event, args: event.args.map(() => REDACTED) };
  if (event.kind !== "error") return event;
  const masked = { ...event, message: REDACTED };
  if (event.name !== undefined) masked.name = REDACTED;
  if (event.value !== undefined) masked.value = REDACTED;
  if (event.stack !== undefined) {
    try {
      masked.stack = redactedStack(event.stack, true, event.message);
    } catch {
      masked.stack = REDACTED;
    }
  }
  return masked;
}
