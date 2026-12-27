import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector!.trim(),
  declarations: body!.split(";").map((line) => line.trim()).filter(Boolean),
}));
const screenshotRules = rules.filter(({ selector }) => /\.(screenshots|shot-)/.test(selector));
/** The values UiFn gives these tokens at the browser's own text size. */
const TOKENS = {
  "--uifn-space-1": "4px",
  "--uifn-space-2": "8px",
  "--uifn-radius-sm": "4px",
  "--uifn-radius-full": "9999px",
  "--uifn-border-width-default": "1px",
  "--uifn-border-width-strong": "2px",
  "--uifn-typography-size-sm": "13px",
};

describe("screenshot styles", () => {
  it("use the UiFn token wherever one has the value", () => {
    expect(screenshotRules.length).toBeGreaterThan(20);
    const literal = [
      /^(gap|margin|padding)(-\w+)?:.*(?<![\w.-])[48]px/,
      /^border-radius: (4|999|9999)px/,
      /^(border(-\w+)?|outline): [12]px/,
      /^(stroke-)?width: [12]px/,
      /^box-shadow:.* 1px/,
      /^font-size: 13px/,
    ];
    const found = screenshotRules.flatMap(({ selector, declarations }) => declarations
      .filter((declaration) => literal.some((pattern) => pattern.test(declaration)))
      .map((declaration) => `${selector} { ${declaration} }`));
    expect(found).toEqual([]);
    expect(rules.find(({ selector }) => selector === ".shot-heading strong")?.declarations).toContain("font-size: var(--uifn-typography-size-sm)");
  });

  it("have every token they use, since no UiFn theme is loaded in the editor", () => {
    const root = rules.find(({ selector }) => selector === ":root")!.declarations;
    expect(root).toEqual(expect.arrayContaining(Object.entries(TOKENS).map(([name, value]) => `${name}: ${value}`)));
    const used = new Set([...css.matchAll(/var\((--uifn-[\w-]+)/g)].map(([, name]) => name));
    expect([...used].sort()).toEqual(Object.keys(TOKENS).sort());
  });
});
