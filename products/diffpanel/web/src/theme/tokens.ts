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
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of each top-level rule, by selector. A rule inside `@media` or any other block never counts: it would not apply unconditionally. */
export function topLevelRules(css: string): Array<{ selector: string; body: string }> {
  const rules: Array<{ selector: string; body: string }> = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === ";" && depth === 0) {
      start = i + 1; // A statement such as `@layer a, b;` or `@import ...;` has no block.
    } else if (ch === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const selector = css.slice(start, open).trim();
        const body = css.slice(open + 1, i);
        if (!selector.startsWith("@") && !body.includes("{")) rules.push({ selector, body });
        start = i + 1;
      }
    }
  }
  return rules;
}

const rules = topLevelRules(appCss);

// A trailing `!important`. An escaped `\!` is ordinary text of the value.
const IMPORTANT = /^((?:\\[^]|[^\\])*?)!\s*important$/i;

// A property name, which CSS lets contain any non-ASCII character. An escaped name is refused, not decoded: it could spell a token.
const PROPERTY = /^[\w\-\u{80}-\u{10ffff}]+$/u;

// What may follow a whole name. The parser also ends a name at other Unicode spaces, such as U+1680, which CSS keeps in it.
const NAME_END = /^[ \t\r\n\f]*:/;

/**
 * The `--dp-*` declarations in these rule bodies, in order. The last declaration of a token wins, except that one
 * marked `!important` beats any without it. The marker is not part of the value. A declaration the parser cannot
 * separate, such as one after a doubled semicolon, or whose name it cuts short, throws.
 */
export function parseDeclarations(...bodies: string[]): TokenMap {
  const tokens: TokenMap = {};
  const important = new Set<string>();
  const css = bodies.map((body) => `x{${body}}`).join("\n");
  for (const rule of parseCss(css).children) {
    for (const node of rule.type === "Rule" ? rule.block.children : []) {
      if (node.type !== "Declaration") continue;
      const { property, value } = node;
      const whole = PROPERTY.test(property) && NAME_END.test(css.slice(node.start + property.length, node.end));
      if (!whole) throw new Error(`Cannot read the declaration ${property}: ${value}`);
      if (!property.startsWith("--dp-")) continue;
      const marked = value.match(IMPORTANT);
      if (marked) important.add(property);
      else if (important.has(property)) continue;
      tokens[property] = (marked ? marked[1]! : value).trim();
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
