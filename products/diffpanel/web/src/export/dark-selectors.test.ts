// `followSystemScheme` moves each dark rule under the viewer's system setting without splitting selector lists, so a
// top-level dark rule in app.css has to stand alone: in a list it would be dropped from an export or pull its neighbours
// along. The rewrite also has to move it whole, from its first character. Rules inside `@media` or any other block are
// left out by decision (ROLL-361: "the guard covers top-level rules"), because app.css keeps its dark rules at the top
// level. CSS that the parser cannot read makes the test fail.
import { readFileSync } from "node:fs";
import { parseCss, type AST } from "svelte/compiler";
import { describe, expect, it } from "vitest";
import { followSystemScheme } from "./assets";

// Read from disk, to check the stylesheet as written.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");

/** An attribute or pseudo-class name as the browser matches it. The parser decodes `\2d ` but keeps the backslash of `\-`. */
const plainName = (name: string) => name.replace(/\\(.)/g, "$1").toLowerCase();

const simpleSelectors = (list: AST.CSS.SelectorList) =>
  list.children.flatMap((selector) => selector.children.flatMap((part) => part.selectors));

const readsTheme = (simple: AST.CSS.AttributeSelector) => plainName(simple.name) === "data-theme";

/** Every test of the `data-theme` attribute in the list, at any depth, with whether an odd number of `:not(...)` turns it round. */
const themeTests = (list: AST.CSS.SelectorList, negated = false): { value: string | null; negated: boolean }[] =>
  simpleSelectors(list).flatMap((simple) => {
    if (simple.type === "AttributeSelector") {
      return readsTheme(simple) ? [{ value: simple.value, negated }] : [];
    }
    if ((simple.type !== "PseudoClassSelector" && simple.type !== "PseudoElementSelector") || !simple.args) return [];
    return themeTests(simple.args, plainName(simple.name) === "not" ? !negated : negated);
  });

/**
 * Whether the list asks for the dark theme. The app always sets `light` or `dark`, so `:not([data-theme="light"])` does
 * and `:not([data-theme="dark"])` does not. Any other value counts too, so an unusual spelling is reported, not missed.
 */
const asksForDark = (list: AST.CSS.SelectorList) =>
  themeTests(list).some(({ value, negated }) => value !== null && value !== (negated ? "dark" : "light"));

const isRoot = (simple: AST.CSS.SimpleSelector) =>
  simple.type === "PseudoClassSelector" && plainName(simple.name) === "root";

/** Whether the compound can match the root without naming it, as `[data-theme]` and `:is(:root)` do. A class, id or type rules it out. */
const fitsRoot = (compound: AST.CSS.SimpleSelector[]): boolean =>
  compound.every((simple) => {
    if (simple.type === "AttributeSelector" || simple.type === "PseudoElementSelector") return true;
    if (simple.type === "TypeSelector") return simple.name === "*";
    if (simple.type !== "PseudoClassSelector") return false;
    // The root has no ancestors, so only a selector of one compound can match it.
    const alone = (simple.args?.children ?? []).flatMap(({ children }) =>
      children.length === 1 ? children.map(({ selectors }) => selectors) : [],
    );
    const name = plainName(simple.name);
    if (name === "is" || name === "where") return alone.some(fitsRoot);
    return name !== "not" || !alone.some((selectors) => selectors.every(isRoot));
  });

/**
 * What a list is matched against: the root itself, any element, an element that is not the root, or, inside `:has(...)`,
 * only what is below another element.
 */
type Subject = "root" | "any" | "other" | "below";

/**
 * The value, or null, of every `data-theme` test that can be on the root, at any depth. The root of an export has no
 * `data-theme`, so such a test can turn out differently there.
 */
const rootThemeValues = (list: AST.CSS.SelectorList, subject: Subject = "any"): (string | null)[] =>
  list.children.flatMap(({ children }) =>
    subject === "root" && children.length > 1
      ? []
      : children.flatMap(({ selectors }, index) => {
          const next = children[1]?.combinator?.name;
          // Only the first compound can be the root, which has no siblings either.
          const canLead =
            next === undefined ? subject === "any" : subject !== "below" && (next === " " || next === ">");
          const onRoot = subject === "root" || selectors.some(isRoot);
          const reachesRoot = onRoot || (index === 0 && canLead && fitsRoot(selectors));
          const inner: Subject = onRoot ? "root" : reachesRoot ? "any" : "other";
          return selectors.flatMap((simple) => {
            if (simple.type === "AttributeSelector") return reachesRoot && readsTheme(simple) ? [simple.value] : [];
            if (simple.type !== "PseudoClassSelector" || !simple.args) return [];
            return rootThemeValues(simple.args, plainName(simple.name) === "has" ? "below" : inner);
          });
        }),
  );

/**
 * Whether only some of a list, at any depth, depends on a particular theme: a list of several selectors that asks for one,
 * or a `:not(...)` that asks for one along with something else, since `:not(.a.b)` means `:not(.a)` or `:not(.b)`.
 */
const listsTheme = (list: AST.CSS.SelectorList, negated = false): boolean =>
  ((list.children.length > 1 || (negated && simpleSelectors(list).length > 1)) &&
    themeTests(list).some(({ value }) => value !== null)) ||
  simpleSelectors(list).some(
    (simple) =>
      "args" in simple && simple.args && listsTheme(simple.args, (plainName(simple.name) === "not") !== negated),
  );

/** The stylesheet without its byte-order mark, which the parser drops before it counts positions. */
const withoutBom = (css: string) => css.replace(/^\uFEFF/, "");

/** A comment, or a token that can hold the characters of one: an escape, a string or an unquoted `url(...)`. */
const commentOrToken = /\\[^]|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|url\((?:\\[^]|[^)"'\\])*\)|\/\*[^]*?\*\//gi;

/**
 * The parser cannot read a comment inside `[...]`, nor the `*|` of `[*|href]`. Blanks of the same length keep every
 * position, and `[*|data-theme]` still reads as `data-theme`.
 */
const parse = (css: string) =>
  parseCss(
    css
      .replace(commentOrToken, (token) => (token.startsWith("/*") ? " ".repeat(token.length) : token))
      .replace(/\[(\s*)\*(\s*)\|/g, "[$1 $2 "),
  );

/** The top-level rules that read `data-theme`. Not `topLevelRules`: it leaves out a rule with CSS nested in its body. */
const themeRules = (css: string) =>
  parse(css).children.filter((rule) => rule.type === "Rule").filter((rule) => themeTests(rule.prelude).length > 0);

/** Whether the rewrite moves the rule from its first character to its last and leaves the CSS before it as it was. */
const movedWhole = (css: string, { start, end }: AST.CSS.Rule) => {
  const rest = css.slice(start, end).replace(/^:root\[data-theme=(["']?)dark\1\]/, "");
  return (
    followSystemScheme(css.slice(0, end)) ===
    `${followSystemScheme(css.slice(0, start))}@media (prefers-color-scheme:dark){:root${rest}}`
  );
};

/** Whether the rewrite leaves the rule as it was. It can start inside a rule for light, as in `:not(:root[data-theme="dark"])`. */
const leftAlone = (css: string, { start, end }: AST.CSS.Rule) =>
  followSystemScheme(css.slice(0, end)) === `${followSystemScheme(css.slice(0, start))}${css.slice(start, end)}`;

/**
 * Whether an export carries the rule intact. A moved rule loses only its first theme test, so no other test on the root may
 * need the attribute; one for `light` fails in the dark app and in an export alike. A rule left alone may not ask for
 * dark, mix a theme with other selectors in a list, or ask whether the root has the attribute at all.
 */
const carriedIntact = (css: string, rule: AST.CSS.Rule) => {
  const { prelude } = rule;
  const rootValues = rootThemeValues(prelude);
  if (movedWhole(css, rule)) return rootValues.slice(1).every((value) => value === "light");
  return !asksForDark(prelude) && !listsTheme(prelude) && !rootValues.includes(null) && leftAlone(css, rule);
};

const selectorText = (css: string, { prelude }: AST.CSS.Rule) => css.slice(prelude.start, prelude.end);

const themeSelectors = (stylesheet: string) => {
  const css = withoutBom(stylesheet);
  return themeRules(css).map((rule) => selectorText(css, rule));
};

/** The selectors the guard reports: top-level lists that read `data-theme`, and rules that the rewrite would not carry intact. */
const listedThemeSelectors = (stylesheet: string) => {
  const css = withoutBom(stylesheet);
  return themeRules(css)
    .filter((rule) => rule.prelude.children.length > 1 || !carriedIntact(css, rule))
    .map((rule) => selectorText(css, rule));
};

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

  // One table with one body, so the reasons differ and the check does not.
  describe.each(
    Object.entries({
      "is a list, wherever it reads the theme": [
        '.x, ::slotted([data-theme="dark"])',
        ':root[data-theme="light"], .x',
        ':root[*|data-theme="dark"], .x',
      ],
      "the rewrite would not move whole": [
        ':is(:root[data-theme="dark"])',
        '.a :root[data-theme="dark"]',
        '::slotted([data-theme="dark"])',
        '[data-theme="dark"] .a',
        ':root[data-theme="dark" i]',
        ':root[data-theme="\\64 ark"]',
        ':root:not([data-theme="light"]) .a',
        ':root:NOT([data-theme="light"])',
        ':is(:root:not([data-theme="light"]), .x)',
        ':root:not(:is([data-theme="light"], .x))',
        ':root:n\\ot([data-theme="light"])',
        ':root:n\\6ft([data-theme="light"])',
        ':root:not(:not([data-theme="dark"]))',
        ':not(:root[data-theme="dark"])',
        ':not(:root[data-theme="dark"], .x) .y',
      ],
      "still tests the theme of the root once moved": [
        ':root[data-theme="dark"]:is([data-theme="dark"], .fallback)',
        ':root[data-theme="dark"][data-theme]',
        ':root[data-theme="dark"]:not([data-theme="dark"])',
        ':root[data-theme="dark"] :is(:root[data-theme="dark"] .a, .b)',
        ':root[data-theme="dark"] :is([data-theme="dark"] .a, .b)',
      ],
      "the rewrite leaves alone but an export matches differently": [
        ':is(:root:not([data-theme="dark"]), .x)',
        ':is(:root[data-theme="light"], .x) .y',
        ':where(:is(.x, :root[data-theme="light"]))',
        ":root[data-theme]",
        ":root[data-theme] .a",
        ":root:not([data-theme])",
        ":is(:root[data-theme], .x)",
        ":where(:root)[data-theme]",
        ":is(:root)[data-theme] .a",
        "[data-theme] .badge",
        ":is([data-theme] .badge, .fallback)",
        ":is([data-theme], .x) > .badge",
        ':root:not([data-theme="dark"].compact)',
        ':root:not(.compact[data-theme="dark"]) .a',
        "[data-theme]::before",
      ],
    }),
  )("reports a rule that %s", (_reason, selectors) => {
    it.each(selectors)("%j", (selector) => {
      expect(listedThemeSelectors(`${selector} { color: inherit }`)).toEqual([selector]);
    });
  });

  it("reports a lone dark rule with CSS nested in its body", () => {
    const selector = ':root[data-theme="dark"]';
    expect(listedThemeSelectors(`${selector} { & > .y { color: inherit } }`)).toEqual([selector]);
  });

  it("reports a dark rule when the rewrite would start in the comment before it", () => {
    const selector = ':root[data-theme="dark"]';
    expect(listedThemeSelectors(`/* ${selector} */ ${selector} { color: inherit }`)).toEqual([selector]);
  });

  it.each([
    ':root[data-theme="dark"] :is(.badge[data-theme], .fallback)',
    ':root[data-theme="dark"] dialog::backdrop',
    ':root[data-theme="dark"]:not([data-theme="light"])',
    ":root[data-theme='dark'] .a",
    ":root[data-theme=dark] .a",
    ':root[data-theme="light"] .a',
    ':root:not([data-theme="dark"])',
    ':root:not([data-theme="dark"]) .a',
    ':root:not(:not([data-theme="light"]))',
    ".badge[data-theme]",
    ":is(.badge[data-theme], .fallback)",
    ':root[data-theme="dark"]:is([data-theme="light"], .a)',
    ':root[data-theme="dark"]:has(.badge[data-theme])',
    ":root:has(.badge[data-theme])",
    ":root:has([data-theme] .badge)",
    ':root[data-theme="dark"] [data-theme] .a',
    ".a :is([data-theme], .b)",
    "[data-theme] + .a",
    ":not(:root)[data-theme] .a",
    ":is(.badge, .chip)[data-theme]",
    ':root:not(:not([data-theme="light"].compact))',
    ":root:is(.panel [data-theme])",
  ])("accepts %j, which the rewrite moves whole or has no need to move", (selector) => {
    expect(listedThemeSelectors(`.a { color: inherit } ${selector} { color: inherit }`)).toEqual([]);
  });

  it.each([
    "[*|href]",
    "[ *|href]",
    "[*|/**/href]",
    "[/* a */*/* b */|/* c */href/* d */]",
    '[title="[*|x"]',
    '[title="/*"]',
    "[title='/*']",
    ".x\\/*",
  ])("reads past %j to a dark selector list", (unrelated) => {
    const selector = '.a, :root[data-theme="dark"]';
    expect(listedThemeSelectors(`${unrelated} { color: inherit } ${selector} { color: inherit }`)).toEqual([selector]);
  });

  it.each([
    "/*.png",
    "a\\)/*.png",
    "a\\'b/*.png",
    'a\\"b/*.png',
  ])("reads past the unquoted address %j, which holds the start of a comment", (address) => {
    const selector = '.a, :root[data-theme="dark"]';
    const css = `.x { background: url(${address}) } ${selector} { color: inherit } /* end */`;
    expect(listedThemeSelectors(css)).toEqual([selector]);
  });

  it("reports the exact selector in a stylesheet with a byte-order mark", () => {
    const selector = '.a, :root[data-theme="dark"]';
    const css = `\uFEFF${selector} { color: inherit }`;
    expect(listedThemeSelectors(css)).toEqual([selector]);
    expect(themeSelectors(css)).toEqual([selector]);
  });

  it("each stand alone, so an export can move them", () => {
    expect(listedThemeSelectors(appCss)).toEqual([]);
    // Both known dark rules, so an empty read cannot pass.
    expect(themeSelectors(appCss)).toEqual(
      expect.arrayContaining([':root[data-theme="dark"]', ':root[data-theme="dark"] dialog::backdrop']),
    );
  });
});
