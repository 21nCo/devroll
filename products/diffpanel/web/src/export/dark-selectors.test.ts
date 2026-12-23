// `followSystemScheme` moves each dark rule under the viewer's system setting without splitting selector lists, so a
// top-level dark rule in app.css has to stand alone: in a list it would be dropped from an export or pull its neighbours
// along. Rules inside `@media` or any other block are left out by decision (ROLL-361: "the guard covers top-level
// rules"), because app.css keeps its dark rules at the top level. CSS that the parser cannot read makes the test fail.
import { readFileSync } from "node:fs";
import { parseCss, type AST } from "svelte/compiler";
import { describe, expect, it } from "vitest";

// Read from disk, to check the stylesheet as written.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");

/** The attribute name as HTML matches it. The parser decodes `\2d ` in a name but keeps the backslash of `\-`. */
const attributeName = (name: string) => name.replace(/\\(.)/g, "$1").toLowerCase();

const simpleSelectors = (list: AST.CSS.SelectorList) =>
  list.children.flatMap((selector) => selector.children.flatMap((part) => part.selectors));

/** The lists inside `:is(...)`, `:not(...)` and the like. */
const innerLists = (list: AST.CSS.SelectorList) =>
  simpleSelectors(list).flatMap((simple) =>
    simple.type === "PseudoClassSelector" && simple.args !== null ? [simple.args] : [],
  );

/** Whether any selector in the list tests the `data-theme` attribute, at any depth. */
const readsTheme = (list: AST.CSS.SelectorList): boolean =>
  simpleSelectors(list).some(
    (simple) => simple.type === "AttributeSelector" && attributeName(simple.name) === "data-theme",
  ) || innerLists(list).some(readsTheme);

/** Whether `data-theme` is read from a list of several selectors, at any depth: the rewrite's match starts inside `:is(` too. */
const listsTheme = (list: AST.CSS.SelectorList): boolean =>
  (list.children.length > 1 && readsTheme(list)) || innerLists(list).some(listsTheme);

/** The selector lists of the top-level rules that read `data-theme`. Not `topLevelRules`: it leaves out a rule with CSS nested in its body. */
const themeLists = (css: string) =>
  parseCss(css).children.flatMap((rule) =>
    rule.type === "Rule" && readsTheme(rule.prelude) ? [rule.prelude] : [],
  );

const themeSelectors = (css: string) => themeLists(css).map(({ start, end }) => css.slice(start, end));

const listedThemeSelectors = (css: string) =>
  themeLists(css)
    .filter(listsTheme)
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
    ':is(:root[data-theme="dark"], .x)',
    ':is(.x, :root[data-theme="dark"]) .y',
    ':is(:where(:root[data-theme="dark"], .x))',
  ])("reports the selector list %j", (selector) => {
    expect(listedThemeSelectors(`${selector} { color: inherit }`)).toEqual([selector]);
  });

  it.each([
    ':root[data-theme="dark"]',
    ':root[data-theme="dark"] :is(.a, .b)',
    ':root[data-theme="dark"] [title="a, b"]',
    ':root[data-theme="dark"]:not(.a, .b)',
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

  it("each stand alone, so an export can move them", () => {
    expect(listedThemeSelectors(appCss)).toEqual([]);
    // Both known dark rules, so an empty read cannot pass.
    expect(themeSelectors(appCss)).toEqual(
      expect.arrayContaining([':root[data-theme="dark"]', ':root[data-theme="dark"] dialog::backdrop']),
    );
  });
});
