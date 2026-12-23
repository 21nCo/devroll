import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast } from "../../../theme/contrast";
import { dark, light, topLevelRules } from "../../../theme/tokens";

const source = readFileSync(`${import.meta.dirname}/GraphChart.svelte`, "utf8");
const rules = topLevelRules(source.match(/<style>([\s\S]*)<\/style>/)![1]!);

/** The colour token a part of the graph is drawn with, read from the component's one rule for it. */
function token(selector: string, property: string): string {
  const own = rules.filter((rule) => new RegExp(`\\${selector}(?![\\w-])`).test(rule.selector));
  expect(own.map((rule) => rule.selector)).toEqual([selector]);
  const values = [...own[0]!.body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)].filter(([, name]) => name === property);
  expect(values).toHaveLength(1);
  return values[0]![2]!.trim().match(/^var\((--dp-[\w-]+)\)$/)![1]!;
}

const parts = [["line", ".edge", "stroke"], ["arrowhead", ".head", "fill"]] as const;

describe("a graph chart's lines and arrowheads", () => {
  for (const [scheme, tokens] of [["light", light], ["dark", dark]] as const) {
    it.each(parts)(`have a ${scheme} %s colour of at least 3:1 on the card`, (_part, selector, property) => {
      expect(contrast(tokens, token(selector, property), "--dp-card")).toBeGreaterThanOrEqual(3);
    });
  }

  it("share one colour", () => {
    expect(token(".edge", "stroke")).toBe(token(".head", "fill"));
  });
});
