import { parse } from "svelte/compiler";
import { describe, expect, it } from "vitest";
import { svelteScriptVariants, svelteVariants } from "./svelte.js";

const typeReexport = 'export type { Variants } from "@iterbar/svelte";';
const closingText = 'export const html = "</script>";';

describe("Svelte scanning around closing script text", () => {
  it("ignores an erased type re-export in a TypeScript module", () => {
    const code = `${closingText}\n${typeReexport}\n// </script >`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([]);
  });

  it.each([
    'export { Variants as Slot } from "@iterbar/svelte";',
    'export { VariantsProvider as Provider } from "@iterbar/svelte";',
    'export const load = () => import("@iterbar/svelte");',
  ])("keeps the closing-tag warning with a runtime edge: %s", (runtime) => {
    const code = `${closingText}\n${typeReexport}\n${runtime}`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([
      { start: code.indexOf("</script>"), slot: null, variants: { reason: "the module's code contains </script>, so its Variants cannot be checked" } },
    ]);
  });

  it("still reads Variants from Svelte component markup", () => {
    const code = '<script module lang="ts">' + typeReexport + '</script>\n'
      + '<script>import { Variants } from "@iterbar/svelte";</script>\n'
      + '<Variants slot="pricing" variants={{ a: First, b: Second }} />';
    expect(svelteVariants({ parse }, code, "App.svelte")).toEqual([
      { start: code.indexOf("<Variants"), slot: "pricing", variants: { variants: ["a", "b"] } },
    ]);
  });
});
