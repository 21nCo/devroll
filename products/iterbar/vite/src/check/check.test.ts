import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import react from "@vitejs/plugin-react";
import { build, type InlineConfig, type PluginOption } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iterbar } from "../index.js";
import { runCheck, type CheckResult } from "./index.js";

// Each fixture is a small app in a temporary folder that resolves this package's React, Svelte and their Vite plugins.
// `@iterbar/react` and `@iterbar/svelte` stay external: the analysis reads the app's source, not theirs.

// Each test runs whole production builds; the first one in a worker also loads Babel and the Svelte compiler.
vi.setConfig({ testTimeout: 90_000 });

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "iterbar-check-")));
  await symlink(join(import.meta.dirname, "..", "..", "node_modules"), join(root, "node_modules"), "dir");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
}

const BUILD = { write: false, rollupOptions: { external: [/^@iterbar\//] } };

async function check(framework: "react" | "svelte", plugins: PluginOption[] = [iterbar()], config: InlineConfig = {}): Promise<CheckResult> {
  const frameworkPlugin = framework === "react" ? react() : svelte();
  return runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [frameworkPlugin, ...plugins], build: BUILD, ...config } });
}

/** The usages without their columns and framework, to compare. */
function found(result: CheckResult): { file: string; line: number; slot: string | null; variants: readonly string[] | null; reason: string | null }[] {
  return result.usages.map(({ file, line, slot, variants, reason }) => ({ file, line, slot, variants, reason }));
}

function reactApp(app: string): Record<string, string> {
  return {
    "index.html": '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { App } from "./App";\ncreateRoot(document.getElementById("root")!).render(<App />);\n',
    "src/App.tsx": app,
  };
}

function svelteApp(app: string): Record<string, string> {
  return {
    "index.html": '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>',
    "src/main.js": 'import { mount } from "svelte";\nimport App from "./App.svelte";\nmount(App, { target: document.getElementById("app") });\n',
    "src/App.svelte": app,
  };
}

const REACT_HEADER = 'import { Variants } from "@iterbar/react";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n';
const SVELTE_HEADER = '<script lang="ts">\n  import { Variants } from "@iterbar/svelte";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n';
const SVELTE_PARTS = { "src/A.svelte": "<p>A</p>\n", "src/B.svelte": "<p>B</p>\n" };

describe("iterbar check: React", () => {
  it("passes a slot with a single variant", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react");
    expect(result).toMatchObject({ passed: true, error: null, leftovers: [] });
    expect(result.usages).toEqual([
      { file: "src/App.tsx", line: 4, column: 26, framework: "react", slot: "pricing", variants: ["a"], reason: null },
    ]);
    expect(result.report).toBe("iterbar check passed: 1 Variants usage, each with a single variant.\n");
  });

  it("fails a slot with two variants, naming it", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    const result = await check("react");
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([expect.objectContaining({ file: "src/App.tsx", slot: "pricing", variants: ["a", "b"] })]);
    expect(result.report).toContain("src/App.tsx:4:26 pricing: a, b");
  });

  it("fails closed on variants it cannot read statically", async () => {
    await write(reactApp(`${REACT_HEADER}const pick = () => ({ a: A });\nexport const App = () => <Variants slot="pricing" default="a" variants={pick()} />;\n`));
    const result = await check("react");
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([
      expect.objectContaining({ slot: "pricing", variants: null, reason: "the variants are a function call" }),
    ]);
  });

  it("reads a constant used only as the variants, and fails closed on spreads, other uses and re-exports", async () => {
    await write({
      ...reactApp(`import * as Iterbar from "@iterbar/react";\nimport { Variants as V } from "@iterbar/react";\nimport { createElement } from "react";\n`
        + "const A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n"
        + "const single = { a: A } as const;\nconst shared = { a: A };\nconst props = { slot: \"x\", default: \"a\", variants: { a: A } };\n"
        + "export const App = () => <>\n"
        + "  <V slot=\"one\" default=\"a\" variants={single} />\n"
        + "  <V slot=\"two\" default=\"a\" variants={shared} />\n"
        + "  <Iterbar.Variants slot=\"three\" default=\"a\" {...props} />\n"
        + "  {createElement(V, props)}\n"
        + "</>;\nexport const used = shared;\n"),
      "src/reexport.ts": 'export { Variants } from "@iterbar/react";\n',
    });
    await writeFile(join(root, "src/main.tsx"), 'import { createRoot } from "react-dom/client";\nimport { App } from "./App";\nimport "./reexport";\n'
      + 'createRoot(document.getElementById("root")!).render(<App />);\n');
    const result = await check("react");
    expect(result.usages.map(({ file, line, slot, variants, reason }) => ({ file, line, slot, variants, reason }))).toEqual([
      { file: "src/App.tsx", line: 10, slot: "one", variants: ["a"], reason: null },
      { file: "src/App.tsx", line: 11, slot: "two", variants: null, reason: expect.stringContaining("the variable shared") },
      { file: "src/App.tsx", line: 12, slot: "three", variants: null, reason: "the variants come from spread props" },
      { file: "src/App.tsx", line: 13, slot: null, variants: null, reason: "Variants is used other than as a JSX element" },
      { file: "src/reexport.ts", line: 1, slot: null, variants: null, reason: expect.stringContaining("re-exported") },
    ]);
    expect(result.passed).toBe(false);
  });

  it("fails closed on a module importing @iterbar/react that no Babel pass compiled", async () => {
    await write({
      "index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      "src/main.js": 'import { Variants } from "@iterbar/react";\nexport { Variants };\n',
    });
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar()], build: BUILD } });
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([expect.objectContaining({ file: "src/main.js", reason: expect.stringContaining("did not compile it") })]);
  });

  it("reads repeated props as React does, and fails closed on destructured, exported and runtime-loaded variants", async () => {
    await write(reactApp(`${REACT_HEADER}const { variants } = { variants: { a: A, b: B } };\nexport const shared = { a: A };\n`
      + "export const App = () => <>\n"
      + "  <Variants slot=\"twice\" default=\"a\" variants={{ a: A }} variants={{ a: A, b: B }} />\n"
      + "  <Variants slot=\"bound\" default=\"a\" variants={variants} />\n"
      + "  <Variants slot=\"exported\" default=\"a\" variants={shared} />\n"
      + "</>;\nexport const later = () => import(`@iterbar/react`);\n"));
    const result = await check("react");
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 7, slot: "twice", variants: ["a", "b"], reason: null },
      { file: "src/App.tsx", line: 8, slot: "bound", variants: null, reason: expect.stringContaining("the variable variants") },
      { file: "src/App.tsx", line: 9, slot: "exported", variants: null, reason: expect.stringContaining("the variable shared") },
      { file: "src/App.tsx", line: 11, slot: null, variants: null, reason: "@iterbar/react is loaded at runtime, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
  });

  it("passes a project whose other uses of Variants are only types", async () => {
    await write({
      ...reactApp(`import { Variants } from "@iterbar/react";\nimport type { Variants as Type } from "@iterbar/react";\nconst A = () => <p>A</p>;\n`
        + "export type { Variants as Slot };\nexport type Props = typeof Variants | typeof Type;\n"
        + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\n"),
      "src/types.ts": 'export type { Variants } from "@iterbar/react";\nexport { type Variants as Other } from "@iterbar/react";\nexport type * from "@iterbar/react";\nexport const ready = true;\n',
    });
    await writeFile(join(root, "src/main.tsx"), 'import { createRoot } from "react-dom/client";\nimport { App } from "./App";\nimport { ready } from "./types";\n'
      + 'if (ready) createRoot(document.getElementById("root")!).render(<App />);\n');
    const result = await check("react");
    expect(result).toMatchObject({ passed: true, error: null });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 6, slot: "pricing", variants: ["a"], reason: null }]);
  });

  it("checks modules from outside the root, with a query, and fails closed on an aliased import", async () => {
    const app = join(root, "app");
    const slot = (name: string) => `${REACT_HEADER}export const ${name} = () => <Variants slot="${name.toLowerCase()}" default="a" variants={{ a: A, b: B }} />;\n`;
    await write({
      "app/index.html": '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
      "app/src/main.tsx": 'import { createRoot } from "react-dom/client";\nimport { Outside } from "../../lib/Outside";\nimport { Query } from "./Query.tsx?x";\n'
        + 'import { Aliased } from "./Aliased";\ncreateRoot(document.getElementById("root")!).render(<><Outside /><Query /><Aliased /></>);\n',
      "app/src/Query.tsx": slot("Query"),
      "app/src/Aliased.tsx": 'import { Variants } from "ui";\nconst A = () => <p>A</p>;\nexport const Aliased = () => <Variants slot="aliased" default="a" variants={{ a: A }} />;\n',
      "lib/Outside.tsx": slot("Outside"),
    });
    const result = await runCheck({ root: app, configFile: false, inlineConfig: {
      logLevel: "silent", plugins: [react(), iterbar()], build: BUILD, resolve: { alias: { ui: "@iterbar/react" } },
    } });
    expect(found(result)).toEqual([
      { file: "../lib/Outside.tsx", line: 4, slot: "outside", variants: ["a", "b"], reason: null },
      { file: "src/Aliased.tsx", line: 1, slot: null, variants: null, reason: expect.stringContaining("imports @iterbar/react under another name") },
      { file: "src/Query.tsx", line: 4, slot: "query", variants: ["a", "b"], reason: null },
    ]);
    expect(result.passed).toBe(false);
  });

  it("builds once when the app's config watches, and fails on what it found", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    const result = await check("react", [iterbar()], { build: { ...BUILD, watch: {} } });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toEqual([expect.objectContaining({ slot: "pricing", variants: ["a", "b"] })]);
  });
});

describe("iterbar check: Svelte", () => {
  it("passes a slot with a single variant", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A }} />\n`) });
    const result = await check("svelte");
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toEqual([
      { file: "src/App.svelte", line: 7, column: 1, framework: "svelte", slot: "pricing", variants: ["a"], reason: null },
    ]);
  });

  it("fails a slot with two variants, naming it", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A, "b": B }} />\n`) });
    const result = await check("svelte");
    expect(result.passed).toBe(false);
    expect(result.report).toContain("src/App.svelte:7:1 pricing: a, b");
  });

  it("fails closed on variants it cannot read statically", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}  let { wide } = $props();\n  const variants = $derived(wide ? { a: A, b: B } : { a: A });\n</script>\n\n<Variants slot="pricing" default="a" {variants} />\n`) });
    const result = await check("svelte");
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([expect.objectContaining({ slot: "pricing", variants: null, reason: expect.stringContaining("the variable variants") })]);
  });

  it("reads a constant used only as the variants, and fails closed on spreads and other uses", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`<script lang="ts">\n  import * as Iterbar from "@iterbar/svelte";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n`
      + "  const single = { a: A } as const;\n  const props = { slot: \"x\", default: \"a\", variants: { a: A, b: B } };\n</script>\n\n"
      + "<Iterbar.Variants slot=\"one\" default=\"a\" variants={single} />\n"
      + "<Iterbar.Variants slot=\"two\" variants={{ a: A }} {...props} />\n"
      + "<svelte:component this={Iterbar.Variants} {...props} />\n") });
    const result = await check("svelte");
    expect(result.usages.map(({ line, slot, variants, reason }) => ({ line, slot, variants, reason }))).toEqual([
      { line: 9, slot: "one", variants: ["a"], reason: null },
      { line: 10, slot: "two", variants: null, reason: "spread props may replace the variants" },
      { line: 11, slot: null, variants: null, reason: "Variants is used other than as an element" },
    ]);
  });

  it("fails closed on a component re-exported from a module script, exported variants and a runtime load", async () => {
    await write({
      ...SVELTE_PARTS,
      "src/Lib.svelte": '<script module>\n  import { Variants as V } from "@iterbar/svelte";\n  import * as Iterbar from "@iterbar/svelte";\n  export { V, Iterbar as All };\n</script>\n',
      ...svelteApp(`<script module lang="ts">\n  import { Variants } from "@iterbar/svelte";\n  import type { Variants as Type } from "@iterbar/svelte";\n  import A from "./A.svelte";\n`
        + "  export const shared = { a: A };\n  export const later = () => import(\"@iterbar/svelte\");\n</script>\n<script lang=\"ts\">\n  import { V } from \"./Lib.svelte\";\n</script>\n\n"
        + "<Variants slot=\"exported\" default=\"a\" variants={shared} />\n<V slot=\"elsewhere\" default=\"a\" variants={{ a: A, b: A }} />\n"),
    });
    const result = await check("svelte");
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 6, slot: null, variants: null, reason: "@iterbar/svelte is loaded at runtime, so its Variants cannot be checked" },
      { file: "src/App.svelte", line: 12, slot: "exported", variants: null, reason: expect.stringContaining("the variable shared") },
      { file: "src/Lib.svelte", line: 4, slot: null, variants: null, reason: "Variants is used other than as an element" },
      { file: "src/Lib.svelte", line: 4, slot: null, variants: null, reason: "Variants is used other than as an element" },
    ]);
    expect(result.passed).toBe(false);
  });

  it("reads script modules, and passes one whose uses of Variants are only types", async () => {
    await write({
      ...SVELTE_PARTS,
      "src/types.ts": 'import type { Variants as Type } from "@iterbar/svelte";\nexport type { Variants } from "@iterbar/svelte";\nexport type Slot = typeof Type;\nexport const ready = true;\n',
      "src/slot.svelte.ts": 'import { Variants } from "@iterbar/svelte";\nexport const Slot: unknown = Variants;\n',
      ...svelteApp(`<script module lang="ts">\n  export type { Variants } from "@iterbar/svelte";\n</script>\n${SVELTE_HEADER}</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A }} />\n`),
    });
    await writeFile(join(root, "src/main.js"), 'import { mount } from "svelte";\nimport App from "./App.svelte";\nimport { ready } from "./types";\n'
      + 'import { Slot } from "./slot.svelte.ts";\nif (ready) mount(App, { target: document.getElementById("app"), props: { Slot } });\n');
    const result = await check("svelte");
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 10, slot: "pricing", variants: ["a"], reason: null },
      { file: "src/slot.svelte.ts", line: 2, slot: null, variants: null, reason: "Variants is used other than as an element" },
    ]);
    await writeFile(join(root, "src/main.js"), 'import { mount } from "svelte";\nimport App from "./App.svelte";\nimport { ready } from "./types";\n'
      + 'if (ready) mount(App, { target: document.getElementById("app") });\n');
    expect(await check("svelte")).toMatchObject({ passed: true, error: null });
  });
});

describe("iterbar check without the analysis", () => {
  it("fails when no build used the Iterbar plugin", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", []);
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("fails when the build fails", async () => {
    await write(reactApp("export const App = () => <p>;\n"));
    const result = await check("react");
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("the build failed") });
  });
});

describe("iterbar() in a plain vite build", () => {
  it("warns about a slot with more than one variant, and the build succeeds", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    const warnings: string[] = [];
    await build({
      root, configFile: false, logLevel: "silent", plugins: [react(), iterbar()], build: BUILD,
      customLogger: {
        info: () => undefined, warn: (message) => warnings.push(message), warnOnce: (message) => warnings.push(message),
        error: () => undefined, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
      },
    });
    expect(warnings.join("\n")).toContain("A Variants slot still has more than one variant");
    expect(warnings.join("\n")).toContain("src/App.tsx:4:26 pricing: a, b");
  });
});
