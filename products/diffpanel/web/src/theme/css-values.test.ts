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

  it("lets a light !important declaration win over a plain dark one", () => {
    const css = ':root[data-theme="dark"] { --dp-a: 2; --dp-b: 2; --dp-c: 2 !important } :root { --dp-a: 1 !important; --dp-b: 1; --dp-c: 1 !important }';
    expect(declarations([":root", ':root[data-theme="dark"]'], topLevelRules(css))).toEqual({ "--dp-a": "1", "--dp-b": "2", "--dp-c": "2" });
  });

  it("does not read !important or a semicolon inside a quoted value as CSS syntax", () => {
    expect(parseDeclarations(`--dp-a: "x !important; y"; --dp-a: serif; --dp-b: 'x; y !important'`)).toEqual({
      "--dp-a": "serif",
      "--dp-b": "'x; y !important'",
    });
  });

  it("reads past an escaped quote inside a quoted value", () => {
    expect(parseDeclarations(String.raw`--dp-a: "x\"; y !important"; --dp-a: serif; --dp-b: "x\"; y"`)).toEqual({
      "--dp-a": "serif",
      "--dp-b": String.raw`"x\"; y"`,
    });
  });

  it("still refuses a negative channel", () => {
    expect(() => onBlack("rgb(-1 0 0)")).toThrow("Cannot read the colour");
    expect(() => onBlack("hsl(0 -10% 50%)")).toThrow("Cannot read the colour");
  });
});
