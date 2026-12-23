import { describe, expect, it } from "vitest";
import { contrast } from "./contrast";
import { declarations, parseDeclarations, topLevelRules } from "./tokens";

const onBlack = (colour: string) => contrast({ "--a": colour, "--b": "rgb(0 0 0)" }, "--a", "--b");

describe("CSS values read as a browser reads them", () => {
  it("clamps an RGB channel above 255", () => {
    expect(onBlack("rgb(600 0 0)")).toBeCloseTo(onBlack("rgb(255 0 0)"), 5);
    expect(onBlack("rgb(0 600 0)")).toBeCloseTo(onBlack("rgb(0 255 0)"), 5);
    expect(onBlack("rgb(0 0 600)")).toBeCloseTo(onBlack("rgb(0 0 255)"), 5);
  });

  it("clamps an HSL saturation or lightness above 100%", () => {
    expect(onBlack("hsl(0 0% 150%)")).toBeCloseTo(21, 5);
    expect(onBlack("hsl(0 150% 50%)")).toBeCloseTo(onBlack("hsl(0 100% 50%)"), 5);
  });

  it("lets an !important declaration win over a later one without it", () => {
    expect(parseDeclarations("--dp-a: 1 !important; --dp-a: 2; --dp-b: 3; --dp-b: 4")).toEqual({ "--dp-a": "1", "--dp-b": "4" });
    expect(parseDeclarations("--dp-a: 1 !important; --dp-a: 2 ! IMPORTANT ; --dp-a: 3;")).toEqual({ "--dp-a": "2" });
  });

  it("holds the priority across two rules with the same selector", () => {
    const css = ":root { --dp-a: 1 !important; --dp-b: 1 } .x { --dp-b: 9 } :root { --dp-a: 2; --dp-b: 2 }";
    expect(declarations(":root", topLevelRules(css))).toEqual({ "--dp-a": "1", "--dp-b": "2" });
  });

  it("still refuses a negative channel", () => {
    expect(() => onBlack("rgb(-1 0 0)")).toThrow("Cannot read the colour");
    expect(() => onBlack("hsl(0 -10% 50%)")).toThrow("Cannot read the colour");
  });
});
