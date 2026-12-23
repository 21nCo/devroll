// Reads the `--dp-*` tokens out of app.css, as the tests in this folder check them. Parsing the stylesheet (not
// importing values from a second place) keeps app.css the one source of colour.
import { readFileSync } from "node:fs";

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

/**
 * The `--dp-*` declarations in a rule body; the last may omit its semicolon. The last declaration of a token wins,
 * except that one marked `!important` beats any without it. The marker is not part of the value.
 */
export function parseDeclarations(body: string): TokenMap {
  const tokens: TokenMap = {};
  const important = new Set<string>();
  for (const [, name, raw] of body.matchAll(/(--dp-[\w-]+)\s*:\s*([^;]+)(?:;|$)/g)) {
    const value = raw!.replace(/!\s*important\s*$/i, "");
    if (value !== raw) important.add(name!);
    else if (important.has(name!)) continue;
    tokens[name!] = value.trim();
  }
  return tokens;
}

/** The `--dp-*` declarations of every rule with this selector, read as one body so priority holds across them. */
export function declarations(selector: string, from = rules): TokenMap {
  return parseDeclarations(from.filter((rule) => rule.selector === selector).map((rule) => rule.body).join(";"));
}

export const light: TokenMap = declarations(":root");
/** The dark scheme as the page sees it: light, with the dark block's values on top. */
export const darkOnly: TokenMap = declarations(':root[data-theme="dark"]');
export const dark: TokenMap = { ...light, ...darkOnly };
