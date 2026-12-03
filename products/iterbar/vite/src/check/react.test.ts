import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { reactVariantsPlugin } from "./react.js";
import type { VariantsUsage } from "./usage.js";

it("reports the last explicit slot unless a later spread can replace it", () => {
  const require = createRequire(import.meta.url);
  const reactPlugin = require.resolve("@vitejs/plugin-react");
  const { transformSync } = createRequire(reactPlugin)("@babel/core") as typeof import("@babel/core");
  const usages: VariantsUsage[] = [];
  transformSync(`
    import { Variants } from "@iterbar/react";
    function App({ props, name }) {
      return <>
        <Variants slot="old" slot="pricing" variants={{ a: 1, b: 2 }} />
        <Variants slot="old" {...props} slot={"pricing"} variants={{ a: 1, b: 2 }} />
        <Variants slot="old" {...props} variants={{ a: 1, b: 2 }} />
        <Variants slot="old" slot={name} variants={{ a: 1, b: 2 }} />
        <Variants slot="old" variants={{ a: 1, b: 2 }} {...props} />
        <Variants slot="pricing" {...{ id: "sample" }} variants={{ a: 1, b: 2 }} />
        <Variants slot="old" {...{ ["slot"]: name }} variants={{ a: 1, b: 2 }} />
      </>;
    }
  `, {
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["jsx"] },
    plugins: [reactVariantsPlugin("App.jsx", (usage) => usages.push(usage), () => {})],
  });

  expect(usages.map(({ slot, variants, reason }) => ({ slot, variants, reason }))).toEqual([
    { slot: "pricing", variants: ["a", "b"], reason: null },
    { slot: "pricing", variants: ["a", "b"], reason: null },
    { slot: null, variants: ["a", "b"], reason: null },
    { slot: null, variants: ["a", "b"], reason: null },
    { slot: null, variants: null, reason: "spread props may replace the variants" },
    { slot: "pricing", variants: ["a", "b"], reason: null },
    { slot: null, variants: ["a", "b"], reason: null },
  ]);
});
