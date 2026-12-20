import { describe, expect, it } from "vitest";
import { contrast, PAIRS } from "./contrast";
import { dark, light } from "./tokens";

describe("Diffpanel colour contrast", () => {
  it("checks the 68 pairs the review mockup checked", () => {
    expect(PAIRS).toHaveLength(68);
  });

  for (const [scheme, tokens] of [["light", light], ["dark", dark]] as const) {
    it(`passes every pair at WCAG AA in the ${scheme} scheme`, () => {
      const failing = PAIRS.map(([fg, bg, min]) => ({ fg, bg, min, ratio: contrast(tokens, fg, bg) }))
        .filter((pair) => pair.ratio < pair.min)
        .map((pair) => `${pair.fg} on ${pair.bg}: ${pair.ratio.toFixed(2)} (needs ${pair.min})`);
      expect(failing).toEqual([]);
    });
  }

  it("measures a known pair", () => {
    expect(contrast({ "--a": "hsl(0 0% 0%)", "--b": "hsl(0 0% 100%)" }, "--a", "--b")).toBeCloseTo(21, 1);
    expect(contrast({ "--a": "rgb(255 255 255 / 0)", "--b": "#fff" }, "--a", "--b")).toBeCloseTo(1, 5);
  });
});
