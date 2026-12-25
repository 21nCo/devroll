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

  it("does not read a token out of another declaration's quoted value", () => {
    expect(parseDeclarations(`--other: "--dp-a: bogus !important; text"; --dp-a: serif;`)).toEqual({ "--dp-a": "serif" });
  });

  it("does not read an escaped bang as the !important marker", () => {
    expect(parseDeclarations(String.raw`--dp-a: Acme\!important; --dp-a: serif`)).toEqual({ "--dp-a": "serif" });
    expect(parseDeclarations(String.raw`--dp-a: Acme\!important`)).toEqual({ "--dp-a": String.raw`Acme\!important` });
    expect(parseDeclarations(String.raw`--dp-a: Acme\\!important; --dp-a: serif`)).toEqual({ "--dp-a": String.raw`Acme\\` });
  });

  it("reads past a declaration with a non-ASCII name", () => {
    expect(parseDeclarations("--other-é: 1; --颜色-🎨: 2; --dp-a: 3; --dp-é: 4")).toEqual({ "--dp-a": "3", "--dp-é": "4" });
  });

  it("refuses an escaped name, which could spell a token", () => {
    expect(() => parseDeclarations(String.raw`--\64p-a: 1`)).toThrow("Cannot read the declaration");
  });

  it("refuses a name the parser cuts short at a Unicode space instead of reading the shorter token", () => {
    expect(() => parseDeclarations("--dp-a: red; --dp-a\u1680: blue !important; --dp-a: green")).toThrow("Cannot read the declaration");
    expect(() => parseDeclarations("--dp-é\u1680: blue")).toThrow("Cannot read the declaration");
    expect(parseDeclarations("--dp-a : 1; --dp-b\t\r\n: 2")).toEqual({ "--dp-a": "1", "--dp-b": "2" });
  });

  it("refuses a declaration it cannot separate instead of skipping it", () => {
    expect(() => parseDeclarations("--dp-a: f(1;; --dp-a: 2)")).toThrow("Cannot read the declaration");
  });

  it("skips empty statements around declarations", () => {
    expect(parseDeclarations("--dp-a: 1;; --dp-a: 2")).toEqual({ "--dp-a": "2" });
    expect(parseDeclarations("; /* x */ ; --dp-a: 1 !important;/* ; */; ;--dp-a: 2;;")).toEqual({ "--dp-a": "1" });
    expect(declarations(":root", topLevelRules(":root { --dp-a: 1;; }"))).toEqual({ "--dp-a": "1" });
  });

  it("keeps semicolons that are part of a value", () => {
    expect(parseDeclarations(`--dp-a: ";;"; --dp-b: url(data:x;;y); --dp-c: a\\;`)).toEqual({ "--dp-a": '";;"', "--dp-b": "url(data:x;;y)", "--dp-c": "a\\;" });
  });

  it("decodes escapes in the !important marker", () => {
    expect(parseDeclarations(String.raw`--dp-a: serif !\69mportant; --dp-a: monospace`)).toEqual({ "--dp-a": "serif" });
    expect(parseDeclarations(String.raw`--dp-a: serif ! /* x */ \49 M\portan\000074 ; --dp-a: monospace`)).toEqual({ "--dp-a": "serif" });
  });

  it("does not read a split word as the !important marker", () => {
    expect(() => parseDeclarations("--dp-a: 1 !im/**/portant; --dp-a: 2")).toThrow("Cannot read the declaration");
    const rules = topLevelRules(":root { --dp-a: 1 !im/* x */portant; --dp-a: 2 }");
    expect(() => declarations(":root", rules)).toThrow("Cannot read the declaration");
    expect(() => parseDeclarations("--dp-a: 1 !important\u1680; --dp-a: 2")).toThrow("Cannot read the declaration");
  });

  it("refuses a value with another bang before the !important marker", () => {
    for (const value of [String.raw`red !!\69mportant`, "red !!important", "red ! x !important", "red !x(y)"]) {
      expect(() => parseDeclarations(`--dp-a: ${value}; --dp-a: green`)).toThrow("Cannot read the declaration");
    }
    expect(parseDeclarations(`--dp-a: f(!) "!" !important; --dp-a: green`)).toEqual({ "--dp-a": 'f(!) "!"' });
  });

  it("reads past a comment between a name and its colon, but not inside the name", () => {
    expect(parseDeclarations("--dp-a/**/: 1; --dp-b /* : */ /* ; */ : 2; /* x */--dp-c: 3")).toEqual({ "--dp-a": "1", "--dp-b": "2", "--dp-c": "3" });
    expect(declarations(":root", topLevelRules(":root { --dp-a/* note */: 1 }"))).toEqual({ "--dp-a": "1" });
    expect(() => parseDeclarations("--dp-/**/a: 1")).toThrow("Cannot read the declaration");
  });

  it("refuses a value whose tokens the parser would join across a comment", () => {
    const joined = ["re/**/d", "re/* x *//* y */d", "1/**/px", "1/**/2", "1/**/%", "#/**/fff", "a/**/(b)", "f(a/**/b)", String.raw`re/**/\64`, String.raw`\72 /**/ed`, String.raw`\,/**/a`];
    for (const value of joined) {
      for (const marker of ["", " !important", String.raw` !\69mportant`]) {
        expect(() => parseDeclarations(`--dp-a: ${value}${marker}; --dp-a: green`), value).toThrow("Cannot read the declaration");
      }
    }
    expect(() => declarations(":root", topLevelRules(":root { --dp-a: re/* x */d }"))).toThrow("Cannot read the declaration");
  });

  it("refuses a value where a numeric escape would take the space beside a comment", () => {
    const joined = ["\\72\r\n/**/ed", "\\72\f/**/ed", "\\72/**/ ed", "\\72/* x *//* y */\r\ned", "\\72/**/ /**/ed", "\\000072/**/\ted"];
    for (const value of joined) {
      expect(() => parseDeclarations(`--dp-a: ${value}; --dp-a: green`), JSON.stringify(value)).toThrow("Cannot read the declaration");
    }
  });

  it("reads a value where a numeric escape keeps its meaning beside a comment", () => {
    const values = { "\\72/**/  ed": "\\72  ed", "\\72 /**/ ed": "\\72  ed", "\\72\r/**/\ned": "\\72\n\ned", "\\72/**/ ,a": "\\72 ,a", "\\72/**/ !important": "\\72" };
    for (const [value, read] of Object.entries(values)) expect(parseDeclarations(`--dp-a: ${value}`), JSON.stringify(value)).toEqual({ "--dp-a": read });
  });

  it("reads long runs of comments without slowing down", () => {
    const run = "/**/".repeat(2_000);
    expect(() => parseDeclarations(`--dp-a: re${run}d`)).toThrow("Cannot read the declaration");
    expect(parseDeclarations(`--dp-a: a ${run}b`)).toEqual({ "--dp-a": "a b" });
    expect(topLevelRules(`:ro${run}! {}`)).toEqual([{ selector: ":ro!", body: "" }]);
  });

  it("reads a value whose comment joins nothing", () => {
    const values = { "/**/a/**/": "a", "a /**/b": "a b", "a/**/ b": "a b", "a/**/,/**/b": "a,b", "f(/**/a/**/)/**/b": "f(a)b", "'x'/**/a": "'x'a", '"/**/"': '"/**/"', "a/**/ /**/!important": "a", "a/**/!important": "a" };
    for (const [value, read] of Object.entries(values)) expect(parseDeclarations(`--dp-a: ${value}`), value).toEqual({ "--dp-a": read });
  });

  it("does not join a selector's words across a comment", () => {
    for (const split of [":ro/**/ot", ":ro/* x *//**/ot", String.raw`:ro/**/\6ft`]) {
      const css = `${split} { --dp-a: blue !important } :root { --dp-a: green }`;
      expect(declarations(":root", topLevelRules(css))).toEqual({ "--dp-a": "green" });
    }
    const dark = ':root[data-theme="dark"]';
    expect(topLevelRules('/* x */:root/* x */[data-theme/**/=/**/"dark"]/**/ {}')).toEqual([{ selector: dark, body: "" }]);
  });

  it("does not join a selector's word to a bracket or a hash across a comment", () => {
    for (const [split, joined] of [[":is/**/(.badge)", ":is(.badge)"], ["#/**/badge", "#badge"], [String.raw`.\,/**/a`, String.raw`.\,a`]] as const) {
      const rules = topLevelRules(`${split} { --dp-a: blue !important } ${joined} { --dp-a: green }`);
      expect(declarations(joined, rules), split).toEqual({ "--dp-a": "green" });
    }
  });

  it("keeps a Unicode space at the edge of a selector, which CSS reads as part of it", () => {
    for (const space of ["\u1680", "\u00a0", "\ufeff", "\v"]) {
      const css = `${space}:root { --dp-a: blue !important } :root${space} { --dp-a: red !important } \t\r\n\f:root\f { --dp-a: green }`;
      expect(declarations(":root", topLevelRules(css)), JSON.stringify(space)).toEqual({ "--dp-a": "green" });
    }
  });

  it("reads only a function named url as an unquoted URL", () => {
    for (const name of ["myurl", "my-url", "éurl", "1url", "#url", String.raw`\6d url`]) {
      expect(() => parseDeclarations(`--dp-a: ${name}(a/**/b)`), name).toThrow("Cannot read the declaration");
    }
    expect(parseDeclarations("--dp-a: url(a/**/b); --dp-b: x,url(a;b)")).toEqual({ "--dp-a": "url(a/**/b)", "--dp-b": "x,url(a;b)" });
  });

  it("refuses a string with no end on its line instead of hiding the rules after it", () => {
    for (const quote of ['"', "'"]) {
      for (const end of ["\n", "\r\n", "\f"]) {
        const css = `.other { font-family: ${quote}broken${end}} :root { --dp-a: red } /* ${quote} */`;
        expect(() => topLevelRules(css), JSON.stringify(css)).toThrow("Cannot read the unclosed string");
        const continued = `.other { font-family: ${quote}a\\${end}b${quote} } :root { --dp-a: red }`;
        expect(declarations(":root", topLevelRules(continued)), JSON.stringify(continued)).toEqual({ "--dp-a": "red" });
      }
    }
  });

  it("ignores what a comment in a stylesheet holds", () => {
    const css = "/* { ; */ :root /* } */ { /* --dp-a: 0; } */ --dp-a: 1 /* !important */; --dp-a: 2 }";
    expect(declarations(":root", topLevelRules(css))).toEqual({ "--dp-a": "2" });
  });

  it("refuses a declaration after a Unicode space that CSS keeps in the name", () => {
    for (const space of ["\u1680", "\u1680 ", "\u00a0", "\v"]) {
      expect(() => parseDeclarations(`--dp-é: red; ${space}--dp-é: blue !important; --dp-é: green`)).toThrow("Cannot read the declaration");
    }
  });

  it("still refuses a negative channel", () => {
    expect(() => onBlack("rgb(-1 0 0)")).toThrow("Cannot read the colour");
    expect(() => onBlack("hsl(0 -10% 50%)")).toThrow("Cannot read the colour");
  });
});
