import { readFileSync } from "node:fs";
import { getTheme, listFirstPartyThemes, themeToVars } from "@uifn/theme";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector!.trim(),
  declarations: body!.split(";").map((line) => line.trim()).filter(Boolean),
}));
const screenshotRules = rules.filter(({ selector }) => /\.(screenshots|shot-)/.test(selector));
// A build script without types, so it is loaded by its address.
const { withUifnTokens } = await import(new URL("../../scripts/uifn-tokens.mjs", import.meta.url).href) as { withUifnTokens: (css: string) => string };

describe("screenshot styles", () => {
  it("use the UiFn token wherever one has the value", () => {
    expect(screenshotRules.length).toBeGreaterThan(20);
    const literal = [
      /^(gap|margin|padding)(-\w+)?:.*(?<![\w.-])[48]px/,
      /^border-radius: (4|999|9999)px/,
      /^(border(-\w+)?|outline): [12]px/,
      /^(stroke-)?width: [12]px/,
      /^(outline-offset|padding): 2px/,
      /^box-shadow:.* 1px/,
      /^font-size: 13px/,
    ];
    const found = screenshotRules.flatMap(({ selector, declarations }) => declarations
      .filter((declaration) => literal.some((pattern) => pattern.test(declaration)))
      .map((declaration) => `${selector} { ${declaration} }`));
    expect(found).toEqual([]);
    expect(rules.find(({ selector }) => selector === ".shot-heading strong")?.declarations).toContain("font-size: var(--uifn-typography-size-sm)");
  });

  it("get the value of every token they use from UiFn, and none of its colors", () => {
    const used = [...new Set([...css.matchAll(/var\((--uifn-[\w-]+)/g)].map(([, name]) => name!))];
    expect(used).toEqual(expect.arrayContaining(["--uifn-space-1", "--uifn-radius-sm", "--uifn-border-width-default", "--uifn-typography-size-sm"]));
    expect(css).not.toMatch(/--uifn-[\w-]+\s*:/);
    const added = withUifnTokens(css).slice(0, -css.length);
    const declared = Object.fromEntries([...added.matchAll(/(--[\w-]+): (.+);/g)].map(([, name, value]) => [name, value]));
    for (const theme of listFirstPartyThemes()) {
      const values: Record<string, string> = themeToVars(getTheme(theme));
      expect(declared).toEqual(Object.fromEntries(used.map((name) => [name, values[name]])));
    }
    expect(Object.keys(declared).filter((name) => name.includes("color"))).toEqual([]);
  });

  it("have a value for every token the component names itself", () => {
    const component = readFileSync(new URL("./screenshots.tsx", import.meta.url), "utf8");
    const named = [...component.matchAll(/var\((--uifn-[\w-]+)/g)].map(([, name]) => name!);
    expect(named).toContain("--uifn-border-width-strong");
    for (const name of named) expect(withUifnTokens(css)).toContain(`${name}: `);
  });

  it("derive the slider thumb width, track extension, and offset from one spacing token", () => {
    const size = "var(--uifn-space-6)";
    expect(rules.find(({ selector }) => selector === ".shot-divider input")?.declarations).toEqual(expect.arrayContaining([
      `left: calc(${size} / -2)`,
      `width: calc(100% + ${size})`,
    ]));
    expect(rules.find(({ selector }) => selector === ".shot-divider input::-webkit-slider-thumb")?.declarations).toContain(`width: ${size}`);
  });

  it("fail the build for a token UiFn does not have", () => {
    expect(() => withUifnTokens("p { gap: var(--uifn-space-made-up); }")).toThrow("UiFn has no token --uifn-space-made-up");
  });
});
