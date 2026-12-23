// `followSystemScheme` moves each dark rule under the viewer's system setting without splitting selector lists, so a
// top-level dark rule in app.css has to stand alone: in a list it would be dropped from an export or pull its neighbours
// along. Rules inside `@media` or any other block are left out by decision (ROLL-361: "the guard covers top-level
// rules"), because app.css keeps its dark rules at the top level.
import { readFileSync } from "node:fs";
import { parseCss, type AST } from "svelte/compiler";
import { describe, expect, it } from "vitest";

// Read from disk, to check the stylesheet as written.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");

/** The attribute name as HTML matches it. The parser decodes `\2d ` in a name but keeps the backslash of `\-`. */
const attributeName = (name: string) => name.replace(/\\(.)/g, "$1").toLowerCase();

/** Fills quoted strings with underscores, at the same length, because the parser rejects a quoted argument such as `:lang("en")`. */
const maskStrings = (css: string) =>
  css.replace(/\/\*[\s\S]*?\*\/|\\.|(["'])(?:\\[\s\S]|(?!\1).)*\1/g, (match, quote?: string) =>
    quote ? "_".repeat(match.length) : match,
  );

/** Whether any selector in the list tests the `data-theme` attribute, also inside `:is(...)` or `:not(...)`. */
const readsTheme = (list: AST.CSS.SelectorList): boolean =>
  list.children
    .flatMap((selector) => selector.children.flatMap((part) => part.selectors))
    .some((simple) =>
      simple.type === "AttributeSelector"
        ? attributeName(simple.name) === "data-theme"
        : simple.type === "PseudoClassSelector" && simple.args !== null && readsTheme(simple.args),
    );

/** The selector lists of the top-level rules that read `data-theme`. Not `topLevelRules`: it leaves out a rule with CSS nested in its body. */
const themeLists = (css: string) =>
  parseCss(maskStrings(css)).children.flatMap((rule) =>
    rule.type === "Rule" && readsTheme(rule.prelude) ? [rule.prelude] : [],
  );

const themeSelectors = (css: string) => themeLists(css).map(({ start, end }) => css.slice(start, end));

const listedThemeSelectors = (css: string) =>
  themeLists(css)
    .filter((list) => list.children.length > 1)
    .map(({ start, end }) => css.slice(start, end));

describe("top-level dark rules in app.css", () => {
  it.each([
    '.a, :root[data-theme="dark"]',
    ':root[data-theme="dark"], .x',
    ':root[data-theme="dark"] :is(.a, .b),\n.x',
    '.x\\(, :root[data-theme="dark"]',
    ':root[data\\-theme="dark"], .x',
    ':root[data\\2d theme="dark"], .x',
    ':root[DATA-THEME="dark"], .x',
    '.x\\", :root[data-theme="dark"]',
  ])("reports the selector list %j", (selector) => {
    expect(listedThemeSelectors(`${selector} { color: inherit }`)).toEqual([selector]);
  });

  it.each([
    ':root[data-theme="dark"]',
    ':root[data-theme="dark"] :is(.a, .b)',
    ':root[data-theme="dark"] [title="a, b"]',
    ".a, .b",
    ".data-theme-label, .b",
    "[data-theme-mode], .b",
  ])("accepts %j", (selector) => {
    expect(listedThemeSelectors(`/* one, two */ ${selector} { color: inherit }`)).toEqual([]);
  });

  it("reports a list whose rule has CSS nested in its body", () => {
    const selector = ':root[data-theme="dark"], .x';
    expect(listedThemeSelectors(`${selector} { & > .y { color: inherit } }`)).toEqual([selector]);
  });

  it("reads past a quoted argument and a comment with an apostrophe", () => {
    const selector = ':root[data-theme="dark"], .x';
    const before = `/* don't */ :lang("en", 'de') { hyphens: auto }`;
    expect(listedThemeSelectors(`${before} ${selector} { color: inherit }`)).toEqual([selector]);
  });

  it("each stand alone, so an export can move them", () => {
    expect(listedThemeSelectors(appCss)).toEqual([]);
    // Both known dark rules, so an empty read cannot pass.
    expect(themeSelectors(appCss)).toEqual(
      expect.arrayContaining([':root[data-theme="dark"]', ':root[data-theme="dark"] dialog::backdrop']),
    );
  });
});
