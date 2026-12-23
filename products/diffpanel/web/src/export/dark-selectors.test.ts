// `followSystemScheme` moves each dark rule under the viewer's system setting without splitting selector lists, so a
// dark rule in app.css has to stand alone: in a list it would be dropped from an export or pull its neighbours along.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { topLevelRules } from "../theme/tokens";

// Read from disk: vitest hands CSS imports back empty, even with `?raw`.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");

const themeSelectors = (css: string) =>
  topLevelRules(css.replace(/\/\*[\s\S]*?\*\//g, ""))
    .map((rule) => rule.selector)
    .filter((selector) => selector.includes("data-theme"));

/** Whether a selector has a comma outside quotes, `[...]` and `(...)`; `:is(.a, .b)` is one selector. */
function isList(selector: string): boolean {
  let depth = 0;
  for (const [token] of selector.matchAll(/"[^"]*"|'[^']*'|[()[\],]/g)) {
    if (token === "(" || token === "[") depth++;
    else if (token === ")" || token === "]") depth--;
    else if (token === "," && depth === 0) return true;
  }
  return false;
}

const listedThemeSelectors = (css: string) => themeSelectors(css).filter(isList);

describe("dark rules in app.css", () => {
  it.each([
    '.a, :root[data-theme="dark"]',
    ':root[data-theme="dark"], .x',
    ':root[data-theme="dark"] :is(.a, .b),\n.x',
  ])("reports the selector list %j", (selector) => {
    expect(listedThemeSelectors(`${selector} { color: inherit }`)).toEqual([selector]);
  });

  it.each([
    ':root[data-theme="dark"]',
    ':root[data-theme="dark"] :is(.a, .b)',
    ':root[data-theme="dark"] [title="a, b"]',
    ".a, .b",
  ])("accepts %j", (selector) => {
    expect(listedThemeSelectors(`/* one, two */ ${selector} { color: inherit }`)).toEqual([]);
  });

  it("each stand alone, so an export can move them", () => {
    expect(listedThemeSelectors(appCss)).toEqual([]);
    // Both known dark rules, so an empty read cannot pass.
    expect(themeSelectors(appCss)).toEqual(
      expect.arrayContaining([':root[data-theme="dark"]', ':root[data-theme="dark"] dialog::backdrop']),
    );
  });
});
