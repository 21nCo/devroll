import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it("takes 4px and 8px spacing, 4px corners and 1px borders from UiFn in every rule", () => {
  const literal = [
    /^((row|column)-)?gap:.*(?<![\w.-])[48]px/,
    /^(margin|padding)(-\w+)?:.*(?<![\w.-])[48]px/,
    /^border-radius:.*(?<![\w.-])4px/,
    /^border(-\w+)?:.*(?<![\w.-])1px/,
  ];
  const declarations = [...css.matchAll(/\{([^{}]*)\}/g)].flatMap(([, body]) => body!.split(";").map((line) => line.trim()));
  expect(declarations.length).toBeGreaterThan(200);
  expect(declarations.filter((declaration) => literal.some((pattern) => pattern.test(declaration)))).toEqual([]);
});
