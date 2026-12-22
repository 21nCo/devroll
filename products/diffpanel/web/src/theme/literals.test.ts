import { readdirSync, readFileSync } from "node:fs";
import { relative, join } from "node:path";
import { describe, expect, it } from "vitest";
import { contrast, PAIRS } from "./contrast";
import { dark, light } from "./tokens";

const SRC = join(import.meta.dirname, "..");

// Colours are named by a token in app.css; a component that writes its own would not follow the scheme.
const NAMED = "white|black|gray|grey|silver|red|green|blue|yellow|orange|purple|pink|brown|cyan|magenta|navy|teal|olive|maroon|lime|aqua|fuchsia|gold|indigo|violet|crimson|tomato|coral|salmon|khaki";
const LITERAL = new RegExp(
  [
    String.raw`#[0-9a-fA-F]{3,8}\b`, // #fff, #1a2b3c
    String.raw`\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*[\d.][^)]*\)`, // a function of numbers; `rgb(from var(--x) ...)` derives from a token
    String.raw`\b(?:rgba?|hsla?)\(\s*none\b`,
    String.raw`(?<![\w-])(?:${NAMED})(?![\w-])(?=\s*[;,)}!]|\s*$|\s+(?:[a-z-]+\())`, // a named colour as a whole value or list item
  ].join("|"),
  "gi",
);

/** The colour literals in source text, ignoring comments. */
export function colourLiterals(text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "");
  return code.split("\n").flatMap((line) => [...line.matchAll(LITERAL)].map((m) => m[0]));
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(svelte|css|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe("Diffpanel colour literals", () => {
  it("has no colour literal in web/src outside app.css", () => {
    // src/theme reads colours out of app.css to test them; it draws nothing.
    const found = sources(SRC)
      .map((file) => relative(SRC, file))
      .filter((file) => file !== "app.css" && !file.startsWith("theme/"))
      .flatMap((file) => colourLiterals(readFileSync(join(SRC, file), "utf8")).map((hit) => `${file}: ${hit}`));
    expect(found).toEqual([]);
  });

  it("finds the literals it is meant to", () => {
    expect(colourLiterals("a { color: #fff; }")).toEqual(["#fff"]);
    expect(colourLiterals("a { background: rgb(0 0 0 / .2); }")).toEqual(["rgb(0 0 0 / .2)"]);
    expect(colourLiterals("a { box-shadow: 0 1px 2px rgba(15, 20, 30, .12); }")).toEqual(["rgba(15, 20, 30, .12)"]);
    expect(colourLiterals("a { border: 1px solid hsl(151 40% 80%); }")).toEqual(["hsl(151 40% 80%)"]);
    expect(colourLiterals("a { color: white; }")).toEqual(["white"]);
    expect(colourLiterals("a { border: 1px solid black }")).toEqual(["black"]);
    expect(colourLiterals("a { background: linear-gradient(red, var(--dp-bg)); }")).toEqual(["red"]);
  });

  it("leaves tokens, derived colours, comments and non-colour words alone", () => {
    expect(colourLiterals("a { color: var(--dp-on-fill); white-space: nowrap; }")).toEqual([]);
    expect(colourLiterals("a { background: rgb(from var(--k-text) calc(r * .8) calc(g * .8) calc(b * .8)); }")).toEqual([]);
    expect(colourLiterals("/* white labels at #fff */ <!-- black -->")).toEqual([]);
    expect(colourLiterals("a { color: transparent; border-color: currentColor; fill: none; }")).toEqual([]);
    expect(colourLiterals("<p>Needs a red flag</p>")).toEqual([]);
  });
});

describe("Diffpanel chosen decision buttons", () => {
  const KINDS = ["--dp-ok-text", "--dp-danger-text", "--dp-warn-text", "--dp-later"];

  it("fills a chosen button with the kind's text colour and labels it with the on-fill colour", () => {
    const bar = readFileSync(join(SRC, "review/DecisionBar.svelte"), "utf8");
    expect(bar).toMatch(/\.act\.chosen[^{]*\{[^}]*background: var\(--k-text\);[^}]*color: var\(--dp-on-fill\);/);
  });

  for (const [scheme, tokens] of [["light", light], ["dark", dark]] as const) {
    it(`gives the label 4.5:1 on every kind's fill in ${scheme}`, () => {
      for (const kind of KINDS) {
        expect(PAIRS.some(([fg, bg, min]) => fg === "--dp-on-fill" && bg === kind && min >= 4.5), kind).toBe(true);
        expect(contrast(tokens, "--dp-on-fill", kind), kind).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
