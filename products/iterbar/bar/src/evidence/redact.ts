import type { ErrorEvidenceEvent, EvidenceEvent, SerializedValue } from "catchfn";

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
/**
 * Ordinary words holding a sensitive word (`possession`, `obsession`, `carelessness`), left out first. `authentic` is
 * not one: it also starts names such as `authenticCode`.
 */
const ORDINARY_WORD = /possess|obsess|lessnes/g;
/** Sensitive names written as two words (`api key`, `card_number`, `socialSecurity`). */
const SENSITIVE_PAIRS = new Set(["api key", "access key", "credit card", "card number", "social security"]);
/** The same names with nothing between their words, for a name formed where two printed pieces meet. */
const SPLIT_NAMES = [...SENSITIVE_WORDS, "socialsecurity"];
/** The words of a text: runs of lowercase letters (with a leading capital), capitals, or digits. */
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

/**
 * A URL, or a path standing on its own (`GET /auth/session`, `/app/(auth)/login`), whose words are not names. Each
 * part is matched atomically and must end where a path ends, so `/password=…` is still read as a name, and a quoted
 * member name (`{'/auth':…}`) is not a path.
 */
const URL_OR_PATH = /(?<![\w)\]}/.~%+!-])(?:(?:[a-z][a-z\d]{0,31}:)?\/\/(?=([^\s/?#"'<>,{}\\]*))\1(?=((?:\/[\w.~%+!@()-]*)*))\2|(?=((?:\/[\w.~%+!@()-]*)+))\3(?!["'`]\s*:))(?=$|[\s?#;"'<>()[\]{}\\,]|:\d)/gi;
/**
 * Slashes that start a URL's authority (not a path's `//`), and the authority: everything up to whitespace or `/?#`,
 * as a URL parser reads it (which drops tabs and newlines), whatever punctuation a password holds.
 */
const AUTHORITY = /(?<![\w.~%+!/-])\/{2,}((?:[^\s/?#]|[\t\n\r])*)/g;
/** A scheme a URL parser ends the authority at `\` for, or none (a scheme-relative URL resolves against the page's). */
const SPECIAL_SCHEME = /(?:^|[^\w+.-])(?:https?|wss?|ftp|file):$|(?:^|[^\w+.:-])$/i;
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
/**
 * A stack frame line, with or without a location: V8 (`    at f (url:1:2)`, `    at <anonymous>`), Firefox and Safari
 * (`f@url:1:2`), or a React component stack (`    in li (at App.tsx:9)`). Only its line and column are attached.
 */
const FRAME = String.raw`^[ \t]+at[ \t]+(?:(?:async|new)[ \t]+)?(?:[^\s(]*[:/\\<][^\s(]*|[^(\n]*\([^)\n]*\))|^[^\s@]*@\S*:\d+:\d+|^[ \t]+in[ \t]+\S+[ \t]+\((?:at|created by)[ \t]`;
const FRAME_LINE = new RegExp(FRAME);
const HOLDS_FRAME = new RegExp(FRAME, "m");
/** A line, and a column, ending a location. */
const POSITION = /:(\d{1,7})(?::(\d{1,7}))?$/;
/** The name of a source file, before any query or fragment. */
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|json|map|wasm)$/i;
/** Where a URL or path starts: a scheme, `/`, `./`, `../`, `~/`, a drive or a UNC share. */
const PATH_START = /^(?:[a-z][\w+.-]*:\/\/|\.{0,2}\/|~\/|[a-z]:\\|\\\\)/i;
/** A token of text that may name a location: up to whitespace, quotes, brackets, `,` or `;`. */
const TOKEN = /[^\s"'`()[\]{}<>,;]+/g;
/** A `%` that does not start a percent escape: a format specifier, so a path holding one is printed text. */
const SPECIFIER = /%(?![\da-f]{2})/i;
/** A `%` and the character after it, as a console format string may hold one. */
const PERCENT_PAIR = /%[\s\S]?/g;
/** How many JSON values one text is read as, one after another. */
const JSON_VALUES = 8;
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
function sensitiveWord(whole: string): boolean {
  if (SENSITIVE_WORDS.has(whole)) return true;
  const word = whole.replace(ORDINARY_WORD, " ");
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

/** Whether `text` has a URL authority holding an `@`, which a URL parser reads as user info. */
function userInfo(text: string): boolean {
  for (const match of text.matchAll(AUTHORITY)) {
    const special = SPECIAL_SCHEME.test(text.slice(Math.max(0, match.index - 8), match.index));
    if ((special ? match[1]!.split("\\")[0]! : match[1]!).includes("@")) return true;
  }
  return false;
}

/** Whether one reading of a text holds a credential cue (read apart from URL user info for JSON text, `members`). */
function readingCue(text: string, members = false): boolean {
  if ((!members && userInfo(text)) || KEY_PARAMETER.test(text)) return true;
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

/**
 * The JSON value a reading holds from its first `{` or `[` to the bracket that closes it, when it stands apart from the text
 * around it (`saved {…}`, not brackets inside a URL's user info), and that text.
 */
function jsonIn(text: string): { value: unknown; around: string } | undefined {
  const start = text.search(/[[{]/);
  const written = start === -1 ? undefined : asJson(text.slice(start));
  if (written === undefined) return undefined;
  const end = start + written.length;
  if (!/(?:^|\s)$/.test(text.slice(0, start)) || !/^(?:$|[\s.,;:!?)])/.test(text.slice(end))) return undefined;
  try {
    const value: unknown = JSON.parse(written.json);
    // A member name written twice keeps only its last value, so the text is read as text.
    if (memberCount(value) !== written.members) return undefined;
    return { value, around: `${text.slice(0, start)} ${text.slice(end)}` };
  } catch {
    return undefined;
  }
}

/** A bare member name in a JS object literal (`{url:…}`). */
const BARE_NAME = /[A-Za-z_$][\w$]*(?=\s*:)/y;

/**
 * The JSON value `text` starts with, up to the bracket that closes it, reading a JS object literal's single-quoted
 * strings and bare member names too: as JSON, how many members it writes (each `:` outside a string) and its length.
 */
function asJson(text: string): { json: string; members: number; length: number } | undefined {
  let json = "";
  let members = 0;
  let depth = 0;
  for (let at = 0; at < text.length;) {
    const char = text[at]!;
    if (char === '"' || char === "'") {
      let value = "";
      for (at += 1; text[at] !== char; at += 1) {
        if (at >= text.length) return undefined;
        if (text[at] === "\\") {
          at += 1;
          value += text[at] === "'" ? "'" : `\\${text[at] ?? ""}`;
        } else value += text[at] === '"' ? '\\"' : text[at];
      }
      json += `"${value}"`;
      at += 1;
      continue;
    }
    BARE_NAME.lastIndex = at;
    const name = /[{,]\s*$/.test(json.slice(-32)) ? BARE_NAME.exec(text) : null;
    if (name !== null) {
      json += `"${name[0]}"`;
      at += name[0].length;
      continue;
    }
    if (char === ":") members += 1;
    depth += "[{".includes(char) ? 1 : "]}".includes(char) ? -1 : 0;
    json += char;
    at += 1;
    if (depth === 0) return { json, members, length: at };
  }
  return undefined;
}

/** How many object members `value` holds, at any depth. */
function memberCount(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const entries = Array.isArray(value) ? value.map((entry) => ["", entry] as const) : Object.entries(value);
  return entries.reduce((count, [, entry]) => count + memberCount(entry), Array.isArray(value) ? 0 : entries.length);
}

/** Whether a JSON value read from text holds a cue; in text, a sensitive member name is one, as it cannot go alone. */
function jsonCue(value: unknown): boolean {
  if (typeof value === "string") return textCue(value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(jsonCue);
  return Object.entries(value).some(([key, entry]) => sensitiveKey(key) || textCue(key) || jsonCue(entry));
}

/**
 * Whether `text` holds a credential cue, or a card number only escapes or percent-encoding form, in any reading. A
 * reading holding JSON is read as JSON from there: each member name and string on its own, and the text around it.
 */
export function textCue(text: string, values = 0): boolean {
  const found = readings(text);
  if (found === undefined) return true;
  const cards = cardCount(text);
  let members = false;
  for (const [level, reading] of found.entries()) {
    if (level > 0 && cardCount(reading) > cards) return true;
    const json = members ? undefined : jsonIn(reading);
    if (json !== undefined) {
      // More JSON values in one text than are read is a cue, so reading stays linear.
      if (values >= JSON_VALUES) return true;
      if (cardCount(JSON.stringify(json.value)) > cards || jsonCue(json.value) || textCue(json.around, values + 1)) return true;
      // Names across members (`"api","key"`) still count, here and in later readings; user info never across members.
      members = true;
    }
    if (readingCue(reading, members)) return true;
  }
  return false;
}

/** Whether an object key names a sensitive value, so its member is replaced whole; a path-like key is read too. */
function sensitiveKey(key: string): boolean {
  return readings(key)?.some((reading) => namesSensitive(reading, true)) ?? true;
}

/** A key that is only a name (`apiKey`, `Set-Cookie`, `/session`, `api key`), so replacing its member leaves nothing to read. */
const NAME_KEY = /^[/$]?[a-z\d]+(?:[._-][a-z\d]+){0,2}$/i;

/**
 * Whether a string in `value` holds a cue. A member under a sensitive key is not read, since it is replaced, but a
 * sensitive key holding more than a name (a URL with `access_token=…`), or a key holding a source location, is a cue.
 */
function valueCue(value: SerializedValue): boolean {
  if (typeof value === "string") return textCue(value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(valueCue);
  return Object.entries(value).some(([key, entry]) => located(key) !== key
    || (sensitiveKey(key) ? !NAME_KEY.test(key) && !SENSITIVE_PAIRS.has(key.toLowerCase()) : textCue(key) || valueCue(entry)));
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

/** The line and column a frame line ends its location with: in its last parentheses, or its last word. */
function framePair(line: string): RegExpExecArray | null {
  const open = line.lastIndexOf("(");
  const close = line.indexOf(")", open);
  const location = open !== -1 && close !== -1 ? line.slice(open + 1, close) : line.trim().split(/\s+/).at(-1)!;
  const pair = POSITION.exec(location);
  return pair?.[2] === undefined ? null : pair;
}

/** The line:column pairs of `text`'s frame lines after the first `skip` lines, one a line, or `[REDACTED]` if none. */
function lineColumns(text: string, skip = 0): string {
  const pairs = text.split(/\r?\n/).slice(skip).flatMap((line) => {
    const pair = FRAME_LINE.test(line) ? framePair(line) : null;
    return pair === null ? [] : [`${Number(pair[1])}:${Number(pair[2])}`];
  });
  return pairs.length === 0 ? REDACTED : pairs.join("\n");
}

/**
 * `text` as attached: a text holding stack frames, as written or decoded, keeps only their line:column pairs, a source
 * file written with a line (`src/a.ts:12:5`, `App.tsx?t=1:12:5`) keeps only its line:column pair, and (`all`, for an
 * error's text) every URL and path is replaced.
 */
function located(text: string, all = false): string {
  const stack = readings(text)?.find((reading) => HOLDS_FRAME.test(reading));
  if (stack !== undefined) return lineColumns(stack);
  return text.replace(TOKEN, (token) => {
    let end = token.length;
    while (end > 0 && ".!?".includes(token[end - 1]!)) end -= 1;
    const replaced = sourceToken(token.slice(0, end), all);
    return replaced === undefined ? token : replaced + token.slice(end);
  });
}

/**
 * What a token naming a source location is attached as: a source file (by its extension) with a line and column as
 * its line:column pair, one with a line only as `[REDACTED]`, and (`all`) any URL, path or source file as `[REDACTED]`.
 */
function sourceToken(token: string, all: boolean): string | undefined {
  const position = POSITION.exec(token);
  const location = position === null ? token : token.slice(0, position.index);
  const source = SOURCE_FILE.test(location.split(/[?#]/, 1)[0]!);
  if (position !== null && source) return position[2] === undefined ? REDACTED : `${Number(position[1])}:${Number(position[2])}`;
  if (all && location.length > 1 && (source || PATH_START.test(location) || location.includes("://"))) return REDACTED;
  return undefined;
}

/**
 * `value` with each member under a sensitive key replaced whole, stack text reduced to line:column pairs and card
 * numbers masked; otherwise as it was.
 */
function structural(value: SerializedValue, all = false): SerializedValue {
  if (typeof value === "string") return cardMasked(located(value, all));
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => structural(entry, all));
  const result: Record<string, SerializedValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    // A replaced key that is already taken is numbered, so no member overwrites another.
    let name = all ? located(key, true) : key;
    for (let n = 2; name !== key && Object.hasOwn(result, name); n += 1) name = `${located(key, true)} ${n}`;
    Object.defineProperty(result, name, {
      value: sensitiveKey(key) ? REDACTED : structural(entry, all),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

/** Whether `at` is a line or column number a frame can have. */
function position(at: number | undefined): boolean {
  return at !== undefined && Number.isInteger(at) && at >= 0 && at < 1e7;
}

/**
 * `out` with the error's source location reduced to line and column numbers: the stack keeps only its frames'
 * line:column pairs (none from the lines that copy the name and message), the script URL is replaced, and a line or
 * column that is not a number a frame can have goes with its pair.
 */
function locationOnly(event: ErrorEvidenceEvent, out: ErrorEvidenceEvent): ErrorEvidenceEvent {
  if (event.stack !== undefined) {
    try {
      // The heading V8 writes first copies the name and message; a stack that does not start with it has none.
      const heading = (event.name || event.message).slice(0, 16);
      const first = event.stack.split(/\r?\n/, 1)[0]!;
      const copied = !FRAME_LINE.test(first) || (heading !== "" && first.startsWith(heading)) ? `${event.name ?? ""}${event.message}`.split("\n").length : 0;
      out.stack = lineColumns(event.stack, copied);
    } catch {
      out.stack = REDACTED;
    }
  }
  if (event.filename !== undefined) out.filename = REDACTED;
  if (!position(event.lineno) || !position(event.colno)) {
    delete out.lineno;
    delete out.colno;
  }
  return out;
}

/**
 * `event` as the bar sends it. catchfn records console arguments and error details as the page gave them, so the
 * decision is made here, per event: a console event in which any string holds a credential cue (a sensitive name,
 * an auth scheme, URL user info or a `key` parameter, read at every level of JSON escaping and percent-encoding, JSON
 * text member by member, or formed where its arguments meet) has every argument replaced whole; an error event with a
 * cue has its message, name and value replaced. Otherwise only members under a sensitive key are replaced and card
 * numbers masked. Source locations keep only line and column numbers: stack text (an error's, or one logged) is
 * reduced to its frames' line:column pairs, a URL or path written with a line to its line:column pair, and an error's
 * script URL and the URLs and paths in its text are replaced. Network and WebSocket events already carry catchfn's
 * redaction.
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
    return event.args.some(valueCue) || joinedCue(event.args) ? maskedEvent(event) : { ...event, args: event.args.map((arg) => structural(arg)) };
  }
  if (event.kind !== "error") return event;
  const frameless = event.stack?.split(/\r?\n/).filter((line) => !FRAME_LINE.test(line)) ?? [];
  const cue = textCue(event.message) || (event.name !== undefined && textCue(event.name))
    || (event.value !== undefined && valueCue(event.value)) || frameless.some(textCue);
  if (cue) return maskedEvent(event);
  const redacted = { ...event, message: cardMasked(located(event.message, true)) };
  if (event.name !== undefined) redacted.name = cardMasked(located(event.name, true));
  if (event.value !== undefined) redacted.value = structural(event.value, true);
  return locationOnly(event, redacted);
}

/** `event` with every console argument, or the error's message, name and value, replaced whole. */
function maskedEvent(event: EvidenceEvent): EvidenceEvent {
  if (event.kind === "console") return { ...event, args: event.args.map(() => REDACTED) };
  if (event.kind !== "error") return event;
  const masked = { ...event, message: REDACTED };
  if (event.name !== undefined) masked.name = REDACTED;
  if (event.value !== undefined) masked.value = REDACTED;
  return locationOnly(event, masked);
}
