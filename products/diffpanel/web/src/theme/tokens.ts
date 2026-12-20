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

// Read from disk, relative to the package (where vitest runs): vitest hands CSS imports back empty, even with `?raw`.
const appCss = readFileSync("src/app.css", "utf8");
const stripped = appCss.replace(/\/\*[\s\S]*?\*\//g, "");

function declarations(selector: string): TokenMap {
  const tokens: TokenMap = {};
  for (const [, sel, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (sel?.trim() !== selector) continue;
    for (const [, name, value] of body!.matchAll(/(--dp-[\w-]+)\s*:\s*([^;]+);/g)) tokens[name!] = value!.trim();
  }
  return tokens;
}

export const light: TokenMap = declarations(":root");
/** The dark scheme as the page sees it: light, with the dark block's values on top. */
export const darkOnly: TokenMap = declarations(':root[data-theme="dark"]');
export const dark: TokenMap = { ...light, ...darkOnly };
