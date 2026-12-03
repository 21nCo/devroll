import { parse } from "svelte/compiler";
import { describe, expect, it } from "vitest";
import { svelteScriptVariants, svelteVariants } from "./svelte.js";

const typeReexport = 'export type { Variants } from "@iterbar/svelte";';
const closingText = 'export const html = "</script>";';

describe("Svelte scanning around closing script text", () => {
  it.each([
    typeReexport,
    'export type * as Iterbar from "@iterbar/svelte";',
  ])("ignores an erased type re-export in a static TypeScript module: %s", (reexport) => {
    const code = `${closingText}\n${reexport}\n// </script >`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([]);
  });

  it("allows erased imports and declarations alongside the re-export", () => {
    const code = `"</script>";\n${typeReexport}\nimport type { Variants as Local } from "@iterbar/svelte"; export type LocalVariants = Local;`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([]);
  });

  it("requires the erased re-export to come from the Svelte package", () => {
    const code = `${closingText}\nimport type { Variants } from "@iterbar/svelte"; export type { Thing } from "other-package";`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([
      { start: code.indexOf("</script>"), slot: null, variants: { reason: "the module's code contains </script>, so its Variants cannot be checked" } },
    ]);
  });

  it("allows ambient declarations and bigint constants alongside uppercase closing text", () => {
    const code = `"</SCRIPT>";\n${typeReexport}\ndeclare const label: string; declare function format(): string; export default interface Props {} export const mask = 1n;`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([]);
  });

  it.each([
    'declare global { interface Window { marker: string } }',
    'declare class Holder {}',
    'declare enum Kind { A }',
  ])("allows a declaration erased at runtime: %s", (statement) => {
    const code = `${closingText}\n${typeReexport}\n${statement}`;
    expect(svelteScriptVariants({ parse }, code, "ui.ts", true)).toEqual([]);
  });

  it.each([
    'export { Variants as Slot } from "@iterbar/svelte";',
    'export { VariantsProvider as Provider } from "@iterbar/svelte";',
    'export { type Variants as Inline } from "@iterbar/svelte";',
    'import { Variants as Unused } from "@iterbar/svelte";',
    'export const load = () => import("@iterbar/svelte");',
    'const pkg = "@iterbar/svelte"; export const load = () => import(/* @vite-ignore */ pkg);',
    'const get = process["get" + "BuiltinModule"]; export const load = (module: string, factory: string, name: string) => get(module)[factory](import.meta.url)(name).Variants;',
    'const handlers = [() => 1] as const; export const initial = handlers[0]();',
    'class Holder { static get = () => import("@iterbar/svelte"); }',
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
