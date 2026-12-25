// Reads the `--dp-*` tokens out of app.css, as the tests in this folder check them. Parsing the stylesheet (not
// importing values from a second place) keeps app.css the one source of colour.
import { readFileSync } from "node:fs";
import { parseCss } from "svelte/compiler";

export type TokenMap = Record<string, string>;

/** Tokens that carry no colour or shadow, so a dark scheme has nothing to say about them. */
export const SCHEME_INDEPENDENT = [
  "--dp-radius",
  "--dp-font",
  "--dp-mono",
  "--dp-text-xs",
  "--dp-text-sm",
  "--dp-text",
] as const;

// Read from disk: vitest hands CSS imports back empty, even with `?raw`.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");

const COMMENT = /\/\*[^]*?\*\//y;
const ESCAPE = /\\(?:[\da-f]{1,6}[ \t\n]?|[^])/iy;
const STRING = /"(?:\\[^]|[^\\"\n])*"|'(?:\\[^]|[^\\'\n])*'/y;
const URL_TOKEN = /url\(\s*(?!["'\s])(?:\\[^]|[^\\)])*\)/iy;

// A piece that the letters after it continue: a word, an escape, or the start of a `#` or `@` word.
const WORD_END = /^\\|[\w\-#@\u{80}-\u{10ffff}]$/u;

/** CSS reads every kind of line end as a newline first. */
const withNewlines = (css: string) => css.replace(/\r\n?|\f/g, "\n");

/** The piece at this index: a comment, an escape with the space that ends it, a quoted string, an unquoted `url()` or a single character. */
function pieceAt(css: string, index: number, previous: string): string {
  const match = (pattern: RegExp) => {
    pattern.lastIndex = index;
    return pattern.exec(css)?.[0];
  };
  const char = css.charAt(index);
  if (char === "/") return match(COMMENT) ?? char;
  if (char === "\\") return match(ESCAPE) ?? char;
  if (char === '"' || char === "'") {
    const string = match(STRING);
    if (string === undefined) throw new Error(`Cannot read the unclosed string: ${css.slice(index, index + 80)}`);
    return string;
  }
  // `myurl(` is another function, whose content is read as usual.
  if (/u/i.test(char) && !WORD_END.test(previous)) return match(URL_TOKEN) ?? char;
  return char;
}

/** The pieces of this CSS in order. A string with no end on its line throws: what follows would be read as part of it. */
function* scan(css: string): Generator<{ piece: string; index: number }> {
  let piece = "";
  for (let index = 0; index < css.length; index += piece.length) {
    piece = pieceAt(css, index, piece);
    yield { piece, index };
  }
}

const isComment = (piece: string) => piece.startsWith("/*");

/** The pieces of this CSS, with each run of comments as one comment. */
const pieces = (css: string): string[] =>
  Array.from(scan(withNewlines(css)), ({ piece }) => piece).filter((piece, at, all) => !isComment(piece) || !isComment(all[at - 1] ?? ""));

/** The bracket depth after this piece. */
function depthAfter(piece: string, depth: number): number {
  if (/^[([{]$/.test(piece)) return depth + 1;
  return /^[)\]}]$/.test(piece) ? Math.max(0, depth - 1) : depth;
}

/** The text without the spaces around it. Unlike `trim()`, this keeps the Unicode spaces, which CSS reads as part of a word. */
function trimSpace(css: string): string {
  const isSpace = (index: number) => /^[ \t\r\n\f]$/.test(css.charAt(index));
  let start = 0;
  let end = css.length;
  while (isSpace(start)) start++;
  while (end > start && isSpace(end - 1)) end--;
  return css.slice(start, end);
}

/** The selector without its comments. One that splits a word, or a word from its `(`, stays, emptied: CSS reads two tokens there. */
const withoutComments = (selector: string) =>
  trimSpace(
    pieces(selector)
      .map((piece, at, all) => {
        if (!isComment(piece)) return piece;
        const splits = WORD_END.test(all[at - 1] ?? "") && /^[\w\-\\(\u{80}-\u{10ffff}]/u.test(all[at + 1] ?? "");
        return splits ? "/**/" : "";
      })
      .join(""),
  );

/** The declarations of each top-level rule, by selector. A rule inside `@media` or any other block never counts: it would not apply unconditionally. */
export function topLevelRules(source: string): Array<{ selector: string; body: string }> {
  const css = withNewlines(source);
  const rules: Array<{ selector: string; body: string }> = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  let nested = false;
  for (const { piece, index } of scan(css)) {
    if (piece === ";" && depth === 0) {
      start = index + 1; // A statement such as `@layer a, b;` or `@import ...;` has no block.
    } else if (piece === "{") {
      nested = depth > 0;
      if (!nested) open = index;
      depth++;
    } else if (piece === "}") {
      depth--;
      if (depth === 0) {
        const selector = withoutComments(css.slice(start, open));
        if (!selector.startsWith("@") && !nested) rules.push({ selector, body: css.slice(open + 1, index) });
        start = index + 1;
      }
    }
  }
  return rules;
}

const rules = topLevelRules(appCss);

/** What follows the first `!` outside brackets, strings and escapes. CSS allows only the word `important` there. */
function afterBang(source: string): string | undefined {
  let depth = 0;
  for (const { piece, index } of scan(source)) {
    if (piece === "!" && depth === 0) return source.slice(index + 1);
    depth = depthAfter(piece, depth);
  }
  return undefined;
}

const unescaped = (identifier: string) =>
  identifier.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|([^]))/giu, (_, hex?: string, char?: string) =>
    hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char!,
  );

// A property name, which CSS lets contain any non-ASCII character. An escaped name is refused, not decoded: it could spell a token.
const PROPERTY = /^[\w\-\u{80}-\u{10ffff}]+$/u;

// What may follow a whole name. The parser also ends a name at other Unicode spaces, such as U+1680, which CSS keeps in it.
const NAME_END = /^[ \t\r\n\f]*:/;

// What may stand between two declarations. The parser also skips other Unicode spaces there, which CSS reads as part of a name.
const GAP = /^[ \t\r\n\f;]*$/;

// Beside one of these, a comment in a value can be dropped. Between any others, dropping it could join two tokens into one.
const APART_BEFORE = /^(?:[ \t\r\n\f:,()[\]{}]|["'][^]+|url\([^]+)$/i;
const APART_AFTER = /^(?:$|[ \t\r\n\f;,)[\]{}"'!/])/;

// A numeric escape with no space of its own. It takes the next one when the comment between them goes, so that space keeps nothing apart.
const OPEN_ESCAPE = /^\\[\da-f]{1,6}$/i;

/** Whether the parser would join what the comment at this index of a value separates. */
function joinsTokens(all: string[], at: number): boolean {
  const before = all[at - 1] ?? "";
  let next = at + 1;
  if (OPEN_ESCAPE.test(before) && /^[ \t\n]$/.test(all[next] ?? "")) next += isComment(all[next + 1] ?? "") ? 2 : 1;
  return !APART_BEFORE.test(before) && !APART_AFTER.test(all[next] ?? "");
}

/**
 * The body without its empty statements, which the parser cannot read. A comment in a value is emptied, and throws if
 * the parser would join what it separates. Any other becomes a space, which may stand before the colon but still ends
 * the name.
 */
function withoutEmptyStatements(body: string): string {
  let css = "";
  let empty = true;
  let inValue = false;
  let depth = 0;
  const all = pieces(body);
  for (const [at, piece] of all.entries()) {
    if (isComment(piece)) {
      if (inValue && joinsTokens(all, at)) throw new Error(`Cannot read the declaration with a comment inside a word: ${body.trim()}`);
      css += inValue ? "/**/" : " ";
    } else if (piece === ";") {
      // The parser ends a declaration here; CSS does not.
      if (depth > 0) throw new Error(`Cannot read the declaration with a semicolon inside brackets: ${body.trim()}`);
      css += empty ? " " : piece;
      empty = true;
      inValue = false;
    } else {
      css += piece;
      depth = depthAfter(piece, depth);
      if (piece === ":") inValue = true;
      if (!/^[ \t\r\n\f]$/.test(piece)) empty = false;
    }
  }
  return css;
}

/**
 * The `--dp-*` declarations in these rule bodies, in order. The last declaration of a token wins, except that one
 * marked `!important` beats any without it. The marker is not part of the value. An empty statement is skipped. A
 * declaration the parser cannot separate, whose name it cuts short, whose value it joins across a comment or whose
 * value has a `!` before anything else, throws.
 */
export function parseDeclarations(...bodies: string[]): TokenMap {
  const tokens: TokenMap = {};
  const important = new Set<string>();
  const css = bodies.map((body) => `x{${withoutEmptyStatements(body)}}`).join("\n");
  for (const rule of parseCss(css).children) {
    if (rule.type !== "Rule") continue;
    let previousEnd = rule.block.start + 1;
    for (const node of rule.block.children) {
      const gap = css.slice(previousEnd, node.start);
      previousEnd = node.end;
      if (node.type !== "Declaration") continue;
      const { property, value } = node;
      const source = css.slice(node.start + property.length, node.end);
      const bang = afterBang(source);
      const marked = bang !== undefined && unescaped(trimSpace(bang.replaceAll("/**/", " "))).toLowerCase() === "important";
      const whole = GAP.test(gap) && PROPERTY.test(property) && NAME_END.test(source);
      if (!whole || (bang !== undefined && !marked)) throw new Error(`Cannot read the declaration ${property}: ${value}`);
      if (!property.startsWith("--dp-")) continue;
      if (marked) important.add(property);
      else if (important.has(property)) continue;
      tokens[property] = (marked ? value.slice(0, value.lastIndexOf("!")) : value).trim();
    }
  }
  return tokens;
}

/**
 * The `--dp-*` declarations of every rule with one of these selectors, read together so priority holds across them.
 * List the selectors from least to most specific, so that a later one wins at equal priority.
 */
export function declarations(selectors: string | readonly string[], from = rules): TokenMap {
  const bodies = [selectors].flat().flatMap((selector) => from.filter((rule) => rule.selector === selector).map((rule) => rule.body));
  return parseDeclarations(...bodies);
}

const LIGHT = ":root";
const DARK = ':root[data-theme="dark"]';

export const light: TokenMap = declarations(LIGHT);
export const darkOnly: TokenMap = declarations(DARK);
/** The dark scheme as the page sees it: both rules match, so the dark block wins except over a light `!important`. */
export const dark: TokenMap = declarations([LIGHT, DARK]);
