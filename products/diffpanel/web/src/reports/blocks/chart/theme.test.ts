import { describe, expect, it } from "vitest";
import { dark, light } from "../../../theme/tokens";
import { CHART_PALETTE, CHART_TOKENS, CHART_TONES, chartColours, toHex } from "./theme";

describe("a chart's colours", () => {
  it.each([
    ["#ABC", "#aabbcc"], ["#a1b2c3", "#a1b2c3"], ["rgb(255, 0, 16)", "#ff0010"], ["rgb(255 0 16)", "#ff0010"],
    ["hsl(0 0% 100%)", "#ffffff"], ["hsl(120, 100%, 25%)", "#008000"], ["hsl(240deg 100% 50%)", "#0000ff"], [" hsl(360 100% 50%) ", "#ff0000"],
  ])("reads %s", (colour, hex) => expect(toHex(colour)).toBe(hex));

  it.each(["", "red", "var(--dp-accent)", "#12345678", "rgb(0 0 0 / .5)", "rgba(0, 0, 0, .5)", "hsl(0 0%)", "color-mix(in srgb, red, blue)", "rgb(50% 50% 50%)", "rgb(-1 0 0)", "hsl(-120 100% 50%)", "hsl(50% 100% 50%)", "hsl(.5turn 100% 50%)", "rgb(1.2.3 0 0)"])("refuses %j", (colour) => {
    expect(() => toHex(colour)).toThrow();
  });

  it.each([["light", light], ["dark", dark]] as const)("are all readable in the %s scheme", (mode, tokens) => {
    for (const token of [...Object.values(CHART_TOKENS), ...CHART_PALETTE, ...Object.values(CHART_TONES)]) expect(() => toHex(tokens[token]!), token).not.toThrow();
    const { theme, tones } = chartColours(mode, (token) => tokens[token]!);
    expect(theme.mode).toBe(mode);
    for (const colour of [theme.background, theme.text, ...theme.palette, ...Object.values(tones)]) expect(colour).toMatch(/^#[\da-f]{6}$/);
  });
});
