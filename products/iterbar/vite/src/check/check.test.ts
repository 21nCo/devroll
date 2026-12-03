import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import react from "@vitejs/plugin-react";
import { build, BuildEnvironment, createBuilder, type InlineConfig, type Plugin, type PluginOption, type Rollup } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iterbar } from "../index.js";
import * as parser from "svelte/compiler";
import { VariantsAnalysis } from "./analysis.js";
import { runCheck, type CheckResult } from "./index.js";
import { activeCheck, type CheckCollector } from "./usage.js";

// Each fixture is a small app in a temporary folder that resolves this package's React, Svelte and their Vite plugins.
// `@iterbar/react` and `@iterbar/svelte` stay external: the analysis reads the app's source, not theirs.

// Each test runs whole production builds; the first one in a worker also loads Babel and the Svelte compiler.
vi.setConfig({ testTimeout: 90_000 });

const CHECK_BUILD_TRACKER = Symbol.for("@iterbar/vite/check-build-tracker");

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

/** A second installation of `package` in the app, which an alias reaches as `ui`. */
async function secondInstallation(name: string): Promise<InlineConfig> {
  const directory = join(root, "vendor/node_modules", name);
  await write({
    [`vendor/node_modules/${name}/package.json`]: JSON.stringify({ name, type: "module", main: "dist/index.js" }),
    [`vendor/node_modules/${name}/dist/index.js`]: "export function Variants() {}\n",
  });
  return { resolve: { alias: { ui: join(directory, "dist/index.js") } } };
}

const BUILD = { write: false, rollupOptions: { external: [/^@iterbar\//] } };

/** A third-party package `ds` in a `node_modules` directory, which re-exports `Variants` from `package`; an alias reaches it. */
async function reexportingDependency(name: string): Promise<InlineConfig> {
  await write({
    "vendor/node_modules/ds/package.json": JSON.stringify({ name: "ds", type: "module", main: "index.js" }),
    "vendor/node_modules/ds/index.js": `export { Variants } from "${name}";\n`,
  });
  return { resolve: { alias: { ds: join(root, "vendor/node_modules/ds/index.js") } } };
}

/** Packages installed in `src/node_modules`, where the app's modules look them up, each with the manifest fields given. */
async function installed(packages: Record<string, Record<string, unknown>>): Promise<void> {
  await write(Object.fromEntries(Object.entries(packages).flatMap(([name, fields]) => [
    [`src/node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js", ...fields })],
    [`src/node_modules/${name}/index.js`, "export function Variants() {}\nexport const tone = \"warm\";\n"],
  ])));
}

/** A build that leaves `ds` and `ds-core` to the runtime, as it does `@iterbar/*`. */
const EXTERNAL_DS: InlineConfig = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /^ds(-core)?$/] } } };

/**
 * A package `name` installed in `src/node_modules` whose entry is `<folder>/index.js`, next to a nested
 * `<folder>/package.json` (`nested`) as packages ship one to set the module type; the owner's manifest has `fields`.
 */
async function nestedPackage(name: string, folder: string, fields: Record<string, unknown>, nested: Record<string, unknown> = { type: "module" }): Promise<void> {
  await write({
    [`src/node_modules/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", type: "module", main: `${folder}/index.js`, ...fields }),
    [`src/node_modules/${name}/${folder}/package.json`]: JSON.stringify(nested),
    [`src/node_modules/${name}/${folder}/index.js`]: "export function Variants() {}\nexport const tone = \"warm\";\n",
  });
}

/** A build that leaves the resolved files of `ds` and `@scope/ds` to the runtime: their external ids are absolute paths. */
const EXTERNAL_DS_FILES: InlineConfig = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /[\\/]node_modules[\\/](?:@scope[\\/])?ds[\\/]/] } } };

/**
 * A folder `packages/design` outside `node_modules`, under the app's manifest (named `app`, with `appFields`), with
 * `package.json` holding `fields` and an entry `dist/index.js` next to a `dist/package.json` that only sets the module
 * type. `design` is an alias to the entry, which the build leaves to the runtime by its absolute path. With `bridge`,
 * the entry re-exports `Variants` from a sibling `dist/bridge.js` that imports `@iterbar/react` undeclared, as Node
 * resolves it from the app's `node_modules`.
 */
async function workspaceFolder(fields: Record<string, unknown>, appFields: Record<string, unknown> = {}, bridge = false): Promise<InlineConfig> {
  await write({
    "package.json": JSON.stringify({ name: "app", private: true, type: "module", ...appFields }),
    "packages/design/package.json": JSON.stringify(fields),
    "packages/design/dist/package.json": JSON.stringify({ type: "module" }),
    "packages/design/dist/index.js": bridge
      ? "export { Variants } from \"./bridge.js\";\nexport const tone = \"warm\";\n"
      : "export function Variants() {}\nexport const tone = \"warm\";\n",
    ...(bridge ? { "packages/design/dist/bridge.js": "export { Variants } from \"@iterbar/react\";\n" } : {}),
  });
  return {
    resolve: { alias: { design: join(root, "packages/design/dist/index.js") } },
    build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /[\\/]packages[\\/]design[\\/]/] } },
  };
}

/**
 * A workspace package `name` in `packages/<name>`, linked into `src/node_modules` as package managers link one, whose
 * manifest lists no Iterbar package but whose `dist/bridge.js` re-exports `Variants` from `iterbarPackage` undeclared.
 */
async function linkedWorkspacePackage(name: string, iterbarPackage: string): Promise<void> {
  await write({
    [`packages/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", type: "module", main: "dist/index.js" }),
    [`packages/${name}/dist/index.js`]: "export { Variants } from \"./bridge.js\";\nexport const tone = \"warm\";\n",
    [`packages/${name}/dist/bridge.js`]: `export { Variants } from "${iterbarPackage}";\n`,
  });
  await mkdir(join(root, "src/node_modules"), { recursive: true });
  await symlink(join(root, "packages", name), join(root, "src/node_modules", name), "dir");
}

/** A build that leaves `design` to the runtime by its name. */
const EXTERNAL_DESIGN: InlineConfig = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, "design"] } } };

/** `@prisma/client` in `src/node_modules`, whose entry re-exports from the generated `.prisma/client` (with `manifest`). */
async function generatedClient(manifest: boolean): Promise<void> {
  await write({
    "src/node_modules/@prisma/client/package.json": JSON.stringify({ name: "@prisma/client", version: "1.0.0", type: "module", main: "index.js" }),
    "src/node_modules/@prisma/client/index.js": "export { tone } from \"../../.prisma/client/index-browser.js\";\n",
    "src/node_modules/.prisma/client/index-browser.js": "export const tone = \"warm\";\n",
    ...(manifest ? { "src/node_modules/.prisma/client/package.json": JSON.stringify({ name: ".prisma/client", main: "index.js" }) } : {}),
  });
}

/** What a plain `vite build` of the fixture warns. */
async function plainBuildWarnings(plugins: PluginOption[], config: InlineConfig = {}): Promise<string> {
  const warnings: string[] = [];
  await build({
    root, configFile: false, logLevel: "silent", plugins, build: BUILD, ...config,
    customLogger: {
      info: () => undefined, warn: (message) => warnings.push(message), warnOnce: (message) => warnings.push(message),
      error: () => undefined, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
    },
  });
  return warnings.join("\n");
}

async function check(framework: "react" | "svelte", plugins: PluginOption[] = [iterbar()], config: InlineConfig = {}): Promise<CheckResult> {
  const frameworkPlugin = framework === "react" ? react() : svelte();
  return runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [frameworkPlugin, ...plugins], build: BUILD, ...config } });
}

/** The usages without their columns and framework, to compare. */
function found(result: CheckResult): { file: string; line: number; slot: string | null; variants: readonly string[] | null; reason: string | null }[] {
  return result.usages.map(({ file, line, slot, variants, reason }) => ({ file, line, slot, variants, reason }));
}

function addSecondVariant(): Plugin {
  return {
    name: "add-second-app-variant",
    transform: {
      order: "pre",
      handler(code, id) {
        if (id === join(root, "src/App.tsx")) return code.replace("a: A", "a: A, b: B");
      },
    },
  };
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
      { file: "src/App.tsx", line: 12, slot: null, variants: null, reason: "the variants come from spread props" },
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

  it("leaves a module Babel cannot parse to the build: a decorated store with a type import passes, a decorated slot fails closed", async () => {
    const decorator = "function logged<T>(value: T, _context: ClassMethodDecoratorContext): T {\n  return value;\n}\n";
    await write({
      ...reactApp(`${REACT_HEADER}import { Store } from "./store";\n`
        + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const store = new Store();\n"),
      "src/store.ts": `import type { Variants } from "@iterbar/react";\n${decorator}export class Store {\n  @logged\n  load(): number {\n    return 1;\n  }\n}\n`
        + "export type Slot = typeof Variants;\n",
    });
    // esbuild compiles the decorators; @vitejs/plugin-react's Babel parser, without the decorators syntax, would throw.
    expect(await plainBuildWarnings([react(), iterbar()])).not.toContain("Variants");
    let result = await check("react");
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null }]);
    expect(result.passed).toBe(true);

    await write(reactApp(`${REACT_HEADER}${decorator}class Panel {\n  @logged\n  render() {\n    return <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n  }\n}\n`
      + "export const App = () => new Panel().render();\n"));
    const reason = "the module imports @iterbar/react, but @vitejs/plugin-react's Babel pass cannot parse it, so its Variants cannot be checked";
    expect(await plainBuildWarnings([react(), iterbar()])).toContain(`src/App.tsx:1:1 (slot not a literal): ${reason}`);
    result = await check("react");
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 1, slot: null, variants: null, reason }]);
    expect(result.passed).toBe(false);

    // With the decorators syntax in the app's own Babel options, the analysis reads the module.
    const decorators = react({ babel: { parserOpts: { plugins: ["decorators"] } } });
    result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [decorators, iterbar()], build: BUILD } });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 10, slot: "pricing", variants: ["a", "b"], reason: null }]);
  });

  it("parses the code @vitejs/plugin-react compiles: a later pre transform that adds a decorated class leaves the module unread", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    // Runs after Iterbar's own pre transform and before @vitejs/plugin-react, whose Babel parser lacks the decorators syntax.
    const injector = (): PluginOption => ({
      name: "decorated-class-injector",
      enforce: "pre",
      transform: {
        order: "pre",
        handler: (code, id) => (id.endsWith("/src/App.tsx")
          ? `${code}function logged<T>(value: T, _context: ClassMethodDecoratorContext): T {\n  return value;\n}\n`
            + "export class Store {\n  @logged\n  load(): number {\n    return 1;\n  }\n}\n"
          : null),
      },
    });
    const reason = "the module imports @iterbar/react, but @vitejs/plugin-react's Babel pass cannot parse it, so its Variants cannot be checked";
    // The same app builds with [injector, react()] alone: esbuild compiles the decorators.
    await build({ root, configFile: false, logLevel: "silent", plugins: [injector(), react()], build: BUILD });
    expect(await plainBuildWarnings([iterbar(), injector(), react()])).toContain(`src/App.tsx:1:1 (slot not a literal): ${reason}`);
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar(), injector(), react()], build: BUILD } });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 1, slot: null, variants: null, reason }]);
    expect(result.passed).toBe(false);
  });

  it("decides with the final Babel options: a later reactBabel hook that breaks the parse leaves the module unread", async () => {
    // A plugin after Iterbar whose `api.reactBabel` hook changes the parser options once Iterbar's hook has run.
    // It changes a copy: @vitejs/plugin-react shares the app's own `parserOpts` between modules.
    const later = (change: (plugins: unknown[]) => unknown[]): PluginOption => ({
      name: "later-react-babel",
      api: {
        reactBabel: (babel: { parserOpts: { plugins: unknown[] } }) => {
          babel.parserOpts = { ...babel.parserOpts, plugins: change([...babel.parserOpts.plugins]) };
        },
      },
    });
    const reason = "the module imports @iterbar/react, but @vitejs/plugin-react's Babel pass fails on it, so its Variants cannot be checked";
    const unread = [{ file: "src/App.tsx", line: 1, slot: null, variants: null, reason }];
    const cases: { app: string; reactPlugin: () => PluginOption; change: (plugins: unknown[]) => unknown[] }[] = [
      // (a) Flow on valid TSX: Babel refuses flow with typescript.
      {
        app: `${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`,
        reactPlugin: () => react(), change: (plugins) => [...plugins, "flow"],
      },
      // (b) Decorators removed from a decorated module that the earlier options parse.
      {
        app: `${REACT_HEADER}function logged<T>(value: T, _context: ClassMethodDecoratorContext): T {\n  return value;\n}\n`
          + "class Panel {\n  @logged\n  render() {\n    return <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n  }\n}\n"
          + "export const App = () => new Panel().render();\n",
        reactPlugin: () => react({ babel: { parserOpts: { plugins: ["decorators"] } } }),
        change: (plugins) => plugins.filter((plugin) => plugin !== "decorators"),
      },
    ];
    for (const { app, reactPlugin, change } of cases) {
      await write(reactApp(app));
      // Without Iterbar, @vitejs/plugin-react skips Babel and the app builds.
      await build({ root, configFile: false, logLevel: "silent", plugins: [reactPlugin(), later(change)], build: BUILD });
      expect(await plainBuildWarnings([iterbar(), reactPlugin(), later(change)])).toContain(`src/App.tsx:1:1 (slot not a literal): ${reason}`);
      const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar(), reactPlugin(), later(change)], build: BUILD } });
      expect(found(result)).toEqual(unread);
      expect(result.passed).toBe(false);
    }

    // (c) A later hook that changes nothing the parse needs: the analysis reads the module.
    await write(reactApp(cases[0]!.app));
    const harmless = later((plugins) => [...plugins, "explicitResourceManagement"]);
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar(), react(), harmless], build: BUILD } });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a", "b"], reason: null }]);
    expect(result.passed).toBe(false);
  });

  it("reports each module's usages only at that module when the app gives @vitejs/plugin-react Babel plugins", async () => {
    // The app's own `babel.plugins` (the React Compiler setup): @vitejs/plugin-react shares that array between modules.
    const appPlugin = () => ({ name: "app-noop", visitor: {} });
    await write({
      ...reactApp(`${REACT_HEADER}import { Other } from "./Other";\nexport const App = () => <><Variants slot="hero" default="a" variants={{ a: A, b: B }} /><Other /></>;\n`),
      "src/Other.tsx": `${REACT_HEADER}\n\nexport const Other = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`,
    });
    const expected = [
      { file: "src/App.tsx", line: 5, slot: "hero", variants: ["a", "b"], reason: null },
      { file: "src/Other.tsx", line: 6, slot: "pricing", variants: ["a", "b"], reason: null },
    ];
    for (const reactPlugin of [() => react(), () => react({ babel: { plugins: [appPlugin] } })]) {
      const warnings = await plainBuildWarnings([reactPlugin(), iterbar()]);
      expect(warnings).toContain("src/App.tsx:5:");
      expect(warnings).toContain("src/Other.tsx:6:");
      expect(warnings).not.toContain("src/App.tsx:6:");
      const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [reactPlugin(), iterbar()], build: BUILD } });
      expect(found(result)).toEqual(expected);
      expect(result.passed).toBe(false);
    }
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

  it("fails closed on an inline module script of index.html", async () => {
    await write({
      "index.html": '<!doctype html><html><body><div id="root"></div><script type="module">\n'
        + 'import { Variants } from "@iterbar/react";\nimport { createElement } from "react";\nimport { createRoot } from "react-dom/client";\n'
        + 'const A = () => null;\ncreateRoot(document.getElementById("root")).render(createElement(Variants, { slot: "inline", default: "a", variants: { a: A, b: A } }));\n'
        + "</script></body></html>",
    });
    const result = await check("react");
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([expect.objectContaining({ file: "index.html", variants: null })]);
  });

  it("fails closed on an import through an alias to another installation of @iterbar/react", async () => {
    await write({
      "index.html": '<!doctype html><html><body><div id="root"></div><script type="module">\n'
        + 'import { Variants } from "ui";\nimport { createElement } from "react";\nimport { createRoot } from "react-dom/client";\n'
        + 'const A = () => null;\ncreateRoot(document.getElementById("root")).render(createElement(Variants, { slot: "inline", default: "a", variants: { a: A, b: A } }));\n'
        + "</script></body></html>",
    });
    const result = await check("react", [iterbar()], await secondInstallation("@iterbar/react"));
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([
      expect.objectContaining({ file: "index.html", variants: null, reason: expect.stringContaining('imports @iterbar/react under another name ("ui")') }),
    ]);
  });

  it("fails closed on a runtime import through an alias next to a type import by the package's name", async () => {
    await write(reactApp('import type { VariantContent } from "@iterbar/react";\nimport { Variants } from "ui";\nconst A = () => <p>A</p>;\n'
      + "export const parts: VariantContent[] = [];\nexport const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: A }} />;\n"));
    const result = await check("react", [iterbar()], { resolve: { alias: { ui: "@iterbar/react" } } });
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: expect.stringContaining('imports @iterbar/react under another name ("ui")') },
    ]);
  });

  it("keeps a leftover when the same file compiles again with a query and one variant at the same place", async () => {
    const choice = (variants: string) => `${REACT_HEADER}export const Choice = () => <Variants slot="pricing" default="a" variants={{ ${variants} }} />;\n`;
    // Both compile the Variants element at the same line and column; the one-variant copy compiles last.
    const multi = `import "./Choice.tsx?single";\n${choice("a: A, b: B")}`;
    const single = `// one variant\n${choice("a: A")}`;
    const queries: PluginOption = {
      name: "choice-queries",
      enforce: "pre",
      load: (id) => (id.endsWith("/Choice.tsx?multi") ? multi : id.endsWith("/Choice.tsx?single") ? single : null),
    };
    await write({ ...reactApp('import { Choice } from "./Choice.tsx?multi";\nexport const App = () => <Choice />;\n'), "src/Choice.tsx": single });
    const result = await check("react", [iterbar(), queries]);
    expect(found(result)).toEqual([{ file: "src/Choice.tsx", line: 5, slot: "pricing", variants: ["a", "b"], reason: null }]);
    expect(result.passed).toBe(false);
  });

  it("fails closed on a quoted runtime re-export of Variants", async () => {
    await write({
      ...reactApp('import { V } from "./ui";\nconst A = () => <p>A</p>;\nexport const App = () => <V slot="pricing" default="a" variants={{ a: A, b: A }} />;\n'),
      "src/ui.ts": 'export { "Variants" as V } from "@iterbar/react";\nexport type { "Variants" as T } from "@iterbar/react";\n',
    });
    const result = await check("react");
    expect(found(result)).toEqual([{ file: "src/ui.ts", line: 1, slot: null, variants: null, reason: expect.stringContaining("re-exported") }]);
    expect(result.passed).toBe(false);
  });

  it("reads a constant only through the imported Variants: not through an inner binding of its name or of the namespace", async () => {
    await write(reactApp('import { Variants as V } from "@iterbar/react";\nimport * as Iterbar from "@iterbar/react";\nconst A = () => <p>A</p>;\n'
      + "const maps = { a: A };\nconst other = { a: A };\n"
      + "function Inner({ V }: { V: (props: object) => null }) {\n  return <V variants={maps} />;\n}\n"
      + "function Shadow() {\n  const Iterbar = { Variants: (props: object) => null };\n  return <Iterbar.Variants variants={other} />;\n}\n"
      + "export const App = () => <>\n"
      + "  <V slot=\"one\" default=\"a\" variants={maps} />\n"
      + "  <Iterbar.Variants slot=\"two\" default=\"a\" variants={other} />\n"
      + "  <Inner V={() => null} />\n  <Shadow />\n</>;\n"));
    const result = await check("react");
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 14, slot: "one", variants: null, reason: expect.stringContaining("the variable maps") },
      { file: "src/App.tsx", line: 15, slot: "two", variants: null, reason: expect.stringContaining("the variable other") },
    ]);
    expect(result.passed).toBe(false);
  });

  it("fails closed on Variants re-exported by a TypeScript import alias", async () => {
    await write({
      ...reactApp('import { V } from "./lib";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
        + "export const App = () => <V slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"),
      "src/lib.ts": 'import * as I from "@iterbar/react";\nexport import V = I.Variants;\n',
    });
    const result = await check("react");
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([expect.objectContaining({ file: "src/lib.ts", variants: null })]);
  });

  it("fails closed on @iterbar/react loaded by an import() the parser keeps as an ImportExpression", async () => {
    await write(reactApp('import { createElement, lazy } from "react";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "const Later = lazy(() => import(\"@iterbar/react\").then(({ Variants }) => ({\n"
      + "  default: () => createElement(Variants, { slot: \"pricing\", default: \"a\", variants: { a: A, b: B } }),\n})));\n"
      + "export const App = () => <Later />;\n"));
    const parsing = react({ babel: { parserOpts: { createImportExpressions: true } } });
    const result = await check("react", [iterbar()], { plugins: [parsing, iterbar()] });
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 4, slot: null, variants: null, reason: "@iterbar/react is loaded at runtime, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([parsing, iterbar()])).toContain("src/App.tsx:4:");
  });

  it("fails closed on a third-party package that re-exports Variants from @iterbar/react", async () => {
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    const config = await reexportingDependency("@iterbar/react");
    const result = await check("react", [iterbar()], config);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/react, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([react(), iterbar()], config)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds");
  });

  it("fails closed on an external dependency that loads @iterbar/react, itself or through its dependencies, or cannot be read", async () => {
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    const usage = (reason: string) => [{ file: "src/App.tsx", line: 1, slot: null, variants: null, reason }];
    const loads = usage("the module imports ds, which loads @iterbar/react, so its Variants cannot be checked");
    await installed({ ds: { peerDependencies: { "@iterbar/react": "^0.1.0" } } });
    const direct = await check("react", [iterbar()], EXTERNAL_DS);
    expect(found(direct)).toEqual(loads);
    expect(direct.passed).toBe(false);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds, which loads");

    await installed({ ds: { dependencies: { "ds-core": "^1.0.0" } }, "ds-core": { optionalDependencies: { "@iterbar/react": "^0.1.0" } } });
    expect(found(await check("react", [iterbar()], EXTERNAL_DS))).toEqual(loads);

    await rm(join(root, "src/node_modules"), { recursive: true });
    expect(found(await check("react", [iterbar()], EXTERNAL_DS)))
      .toEqual(usage("the module imports ds, whose package.json cannot be read, so its Variants cannot be checked"));
  });

  it("fails closed on a bundled third-party module that imports an external dependency loading @iterbar/react", async () => {
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    const config = await reexportingDependency("ds-core");
    await write({ "vendor/node_modules/ds-core/package.json": JSON.stringify({ name: "ds-core", peerDependencies: { "@iterbar/react": "^0.1.0" } }) });
    const external = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, "ds-core"] } } };
    const result = await check("react", [iterbar()], { ...config, ...external });
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/react, so its Variants cannot be checked" },
    ]);
  });

  it("fails closed on an external file of a package that loads @iterbar/react, past a nested package.json", async () => {
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    await nestedPackage("ds", "dist", { peerDependencies: { "@iterbar/react": "^0.1.0" } });
    const result = await check("react", [iterbar()], EXTERNAL_DS_FILES);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/react, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS_FILES)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds, which loads");
  });

  it("fails closed on an external file of a scoped package that loads @iterbar/react, past a nested package.json", async () => {
    await write(reactApp('import { Variants } from "@scope/ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    await nestedPackage("@scope/ds", "esm", { dependencies: { "ds-core": "^1.0.0" } }, { type: "module", sideEffects: false });
    await installed({ "ds-core": { peerDependencies: { "@iterbar/react": "^0.1.0" } } });
    const result = await check("react", [iterbar()], EXTERNAL_DS_FILES);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports @scope/ds, which loads @iterbar/react, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
  });

  it("passes a single-variant slot next to an external file whose package loads neither package, whatever its nested package.json lists", async () => {
    await write(reactApp(`${REACT_HEADER}import { tone } from "@scope/ds";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const label = tone;\n"));
    // A nested manifest is not the package's: Node installs nothing for it, so the dependency it names is not followed.
    await nestedPackage("@scope/ds", "esm", { peerDependencies: { react: "^19.0.0" } }, { name: "@scope/ds/esm", dependencies: { "ds-missing": "^1.0.0" } });
    const result = await check("react", [iterbar()], EXTERNAL_DS_FILES);
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null }]);
    expect(result.passed).toBe(true);
  });

  it("fails closed on an external file outside node_modules under a nameless package.json that loads @iterbar/react", async () => {
    await write(reactApp('import { Variants } from "design";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    const config = await workspaceFolder({ private: true, dependencies: { "@iterbar/react": "^0.1.0" } });
    const result = await check("react", [iterbar()], config);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([react(), iterbar()], config)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports packages/design/dist/index.js, which the build leaves external outside node_modules");
  });

  it("fails closed on an external file outside node_modules of a named package that lists neither package but loads @iterbar/react", async () => {
    await write(reactApp('import { Variants } from "design";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    const config = await workspaceFolder({ name: "design", private: true, type: "module" }, {}, true);
    const result = await check("react", [iterbar()], config);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([react(), iterbar()], config)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports packages/design/dist/index.js, which the build leaves external outside node_modules");
  });

  it("fails closed next to a single-variant slot on an external file outside node_modules whose named package lists neither package", async () => {
    await write(reactApp(`${REACT_HEADER}import { tone } from "design";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const label = tone;\n"));
    const config = await workspaceFolder({ name: "design", private: true, type: "module" });
    const result = await check("react", [iterbar()], config);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
      { file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null },
    ]);
    expect(result.passed).toBe(false);
  });

  it("fails closed on a linked workspace package that the build leaves external by name, whatever its manifest lists", async () => {
    await write(reactApp('import { Variants } from "design";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    await linkedWorkspacePackage("design", "@iterbar/react");
    const result = await check("react", [iterbar()], EXTERNAL_DESIGN);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports design, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DESIGN)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports design, which the build leaves external outside node_modules");
  });

  it("fails closed on an external dependency whose dependency is a linked workspace package", async () => {
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    await installed({ ds: { dependencies: { "ds-core": "^1.0.0" } } });
    await linkedWorkspacePackage("ds-core", "@iterbar/react");
    const result = await check("react", [iterbar()], EXTERNAL_DS);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads a module the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
  });

  it("fails closed on an external package whose legacy main leaves node_modules for a workspace file, itself or as a dependency", async () => {
    await write({
      ...reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
        + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"),
      "packages/design/index.js": "export { Variants } from \"@iterbar/react\";\n",
    });
    // Node resolves `main` from the package's directory with no check that it stays inside it.
    await installed({ ds: { main: "../../../packages/design/index.js" } });
    const result = await check("react", [iterbar()], EXTERNAL_DS);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds, which the build leaves external outside node_modules");

    await installed({ ds: { dependencies: { "ds-core": "^1.0.0" } }, "ds-core": { main: "../../../packages/design/index.js" } });
    expect(found(await check("react", [iterbar()], EXTERNAL_DS))).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads a module the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);

    // Node honours an absolute `main` (CJS resolves it with path.resolve, ESM with new URL(main, package.json)).
    await installed({ ds: { main: join(root, "packages/design/index.js") } });
    const absolute = await check("react", [iterbar()], EXTERNAL_DS);
    expect(absolute.passed).toBe(false);
    expect(found(absolute)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS)).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds, which the build leaves external outside node_modules");
  });

  it("judges the file the runtime selects for an external package by its real path, not the main its manifest spells", async () => {
    const twoVariants = reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n");
    const reexport = "export { Variants } from \"@iterbar/react\";\n";
    await write({ ...twoVariants, "packages/design/index.js": reexport, "packages/design/lib/index.js": reexport });
    const external = { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports ds, which the build leaves external outside node_modules, so its Variants cannot be checked" };
    const warning = "src/App.tsx:1:1 (slot not a literal): the module imports ds, which the build leaves external outside node_modules";
    /** Replaces `ds` with a fresh install with `fields`, then links each of its `links` (a path in it) to a path in the app. */
    const install = async (fields: Record<string, unknown>, links: Record<string, string>, name = "ds") => {
      await rm(join(root, "src/node_modules", name), { recursive: true, force: true });
      await installed({ [name]: fields });
      for (const [path, target] of Object.entries(links)) {
        await rm(join(root, "src/node_modules", name, path), { force: true });
        await mkdir(dirname(join(root, "src/node_modules", name, path)), { recursive: true });
        await symlink(join(root, target), join(root, "src/node_modules", name, path));
      }
    };

    // A: Node tries `main` with `.js`, and `entry.js` links to the workspace file.
    // B: `main` reaches `lib/index.js` through a linked directory.
    // C: without `main`, Node loads `index.js`, a link.
    // An `exports` target that links outside node_modules.
    for (const [fields, links] of [
      [{ main: "entry" }, { "entry.js": "packages/design/index.js" }],
      [{ main: "lib/index" }, { lib: "packages/design/lib" }],
      [{ main: undefined }, { "index.js": "packages/design/index.js" }],
      [{ exports: { ".": { import: "./dist/index.js" } } }, { "dist/index.js": "packages/design/index.js" }],
    ] as const) {
      await install(fields, links);
      const result = await check("react", [iterbar()], EXTERNAL_DS);
      expect(result.passed, JSON.stringify(fields)).toBe(false);
      expect(found(result)).toEqual([external]);
      expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS)).toContain(warning);
    }

    // A subpath import selects its own target: `./*` expands to `./lib/button.js`, in the linked directory.
    await install({ exports: { ".": "./index.js", "./*": "./lib/*.js" } }, { lib: "packages/design/lib" });
    await write({ ...reactApp(twoVariants["src/App.tsx"]!.replace('from "ds"', 'from "ds/button"')), "packages/design/lib/button.js": reexport });
    const subpath: InlineConfig = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /^ds(\/|$)/] } } };
    expect(found(await check("react", [iterbar()], subpath))).toEqual([
      { ...external, reason: "the module imports ds/button, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    await write(twoVariants);

    // The same linked directory in a dependency of ds.
    await install({ dependencies: { "ds-core": "^1.0.0" } }, {});
    await install({ main: "lib/index" }, { lib: "packages/design/lib" }, "ds-core");
    expect(found(await check("react", [iterbar()], EXTERNAL_DS))).toEqual([
      { ...external, reason: "the module imports ds, which loads a module the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);

    // With `exports`, Node never reads `main`, so one left pointing at the workspace file loads nothing.
    await rm(join(root, "src/node_modules/ds-core"), { recursive: true, force: true });
    await install({ exports: "./index.js", main: join(root, "packages/design/index.js") }, {});
    await write(reactApp('import { Variants } from "ds";\nconst A = () => <p>A</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\n"));
    const single = await check("react", [iterbar()], EXTERNAL_DS);
    expect(single.passed).toBe(true);
    expect(await plainBuildWarnings([react(), iterbar()], EXTERNAL_DS)).not.toContain("Variants");
  });

  it("fails closed on an external file spelled under node_modules whose real path is a linked workspace package", async () => {
    await write(reactApp('import { Variants } from "design";\nconst A = () => <p>A</p>;\nconst B = () => <p>B</p>;\n'
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A, b: B }} />;\n"));
    await linkedWorkspacePackage("design", "@iterbar/react");
    // A plugin that leaves `design` external by its path through the link, as a resolver that keeps symlinks would.
    const spelled: PluginOption = { name: "spelled", enforce: "pre", resolveId: (source) => source === "design" ? { id: join(root, "src/node_modules/design/dist/index.js"), external: true } : null };
    const result = await check("react", [iterbar(), spelled]);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
  });

  it("passes a single-variant slot next to a bundled generated dot-directory package, and fails closed when it has no named manifest", async () => {
    await write(reactApp(`${REACT_HEADER}import { tone } from "@prisma/client";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const label = tone;\n"));
    await generatedClient(true);
    const result = await check("react");
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null }]);
    expect(result.passed).toBe(true);

    await rm(join(root, "src/node_modules/.prisma/client/package.json"));
    expect(found(await check("react"))).toEqual([
      { file: "src/App.tsx", line: 1, slot: null, variants: null, reason: "the module imports @prisma/client, whose package.json cannot be read, so its Variants cannot be checked" },
      { file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null },
    ]);
  });

  it("passes a single-variant slot next to external dependencies that load neither package", async () => {
    await write(reactApp(`${REACT_HEADER}import { tone } from "ds";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const label = tone;\n"));
    await installed({ ds: { dependencies: { "ds-core": "^1.0.0" }, peerDependencies: { react: "^19.0.0", "ds-theme": "^1.0.0" } }, "ds-core": {} });
    const external = { build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /^ds(-core)?$/, /^react(-dom)?(\/|$)/] } } };
    const result = await check("react", [iterbar()], external);
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 5, slot: "pricing", variants: ["a"], reason: null }]);
    expect(result.passed).toBe(true);
  });

  it("passes a single-variant slot next to external runtime builtins: a cloudflare: module and an environment builtin", async () => {
    await write(reactApp(`${REACT_HEADER}import { env } from "cloudflare:workers";\nimport { kv } from "edge:kv";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const bindings = [env, kv];\n"));
    const config = { resolve: { builtins: [/^edge:/] }, build: { ...BUILD, rollupOptions: { external: [/^@iterbar\//, /^(?:cloudflare|edge):/] } } };
    const result = await check("react", [iterbar()], config);
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 6, slot: "pricing", variants: ["a"], reason: null }]);
    expect(result.passed).toBe(true);
    expect(await plainBuildWarnings([react(), iterbar()], config)).not.toContain("Variants");
  });

  it("fails closed on an external URL import", async () => {
    await write(reactApp(`${REACT_HEADER}import { tone } from "https://example.com/ds.js";\n`
      + "export const App = () => <Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />;\nexport const label = tone;\n"));
    const result = await check("react");
    expect(result.passed).toBe(false);
    expect(found(result)).toContainEqual(expect.objectContaining({ file: "src/App.tsx", line: 1, slot: null, variants: null }));
  });

  it("builds the root the Vite config names when no root is given", async () => {
    await write({ ...Object.fromEntries(Object.entries(reactApp(
      `${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`,
    )).map(([name, text]) => [`app/${name}`, text])), "vite.config.mjs": `export default { root: ${JSON.stringify(join(root, "app"))} };\n` });
    const result = await runCheck({ configFile: join(root, "vite.config.mjs"), inlineConfig: { logLevel: "silent", plugins: [react(), iterbar()], build: BUILD } });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a", "b"], reason: null }]);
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

  it("fails closed on Variants or a variants map held in a class field, and passes class members only named so", async () => {
    await write({
      ...SVELTE_PARTS,
      "src/Lib.svelte": '<script module>\n  import { Variants } from "@iterbar/svelte";\n  export class Holder {\n    static C = Variants;\n  }\n</script>\n',
      ...svelteApp(`${SVELTE_HEADER}  import { Holder } from "./Lib.svelte";\n  const variants = { a: A };\n  class Map {\n    static map = variants;\n  }\n  Map.map.b = B;\n</script>\n\n`
        + "<Variants slot=\"pricing\" default=\"a\" {variants} />\n<Holder.C slot=\"elsewhere\" default=\"a\" variants={{ a: A, b: B }} />\n"),
    });
    const leftover = await check("svelte");
    expect(found(leftover)).toEqual([
      { file: "src/App.svelte", line: 13, slot: "pricing", variants: null, reason: expect.stringContaining("the variable variants") },
      { file: "src/Lib.svelte", line: 4, slot: null, variants: null, reason: "Variants is used other than as an element" },
    ]);
    expect(leftover.passed).toBe(false);
    const warnings: string[] = [];
    await build({
      root, configFile: false, logLevel: "silent", plugins: [svelte(), iterbar()], build: BUILD,
      customLogger: {
        info: () => undefined, warn: (message) => warnings.push(message), warnOnce: (message) => warnings.push(message),
        error: () => undefined, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
      },
    });
    expect(warnings.join("\n")).toContain("src/Lib.svelte:4");

    await write({
      ...SVELTE_PARTS,
      ...svelteApp(`${SVELTE_HEADER}  class Names {\n    static Variants = 1;\n    variants = 2;\n    Variants() {\n      return this.variants;\n    }\n  }\n  new Names().Variants();\n</script>\n\n`
        + "<Variants slot=\"pricing\" default=\"a\" variants={{ a: A }} />\n"),
    });
    await rm(join(root, "src/Lib.svelte"));
    const named = await check("svelte");
    expect(found(named)).toEqual([{ file: "src/App.svelte", line: 15, slot: "pricing", variants: ["a"], reason: null }]);
    expect(named.passed).toBe(true);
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

  it("fails closed on a script module when a later transform adds a load of @iterbar/svelte the analysis did not read", async () => {
    // The analysis reads src/ui.ts before other transforms. A later plugin then changes its loads of the package, and
    // App.svelte renders what it re-exports under another name, with two variants.
    const inject = (load: string): PluginOption => ({
      name: "inject-load",
      transform: (code, id) => (id.endsWith("/src/ui.ts") ? `${code.replace(/^import \{ Variants as Unused \}.*\n/m, "")}${load}\n` : null),
    });
    const reexport = inject('export { Variants as V } from "@iterbar/svelte";');
    const typeOnly = 'import type { Variants as T } from "@iterbar/svelte";\nexport type Slot = typeof T;\nexport const ready = true;\n';
    await write({
      ...SVELTE_PARTS,
      "src/ui.ts": typeOnly,
      ...svelteApp('<script lang="ts">\n  import { V, ready } from "./ui";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
        + '{#if ready}<V slot="pricing" default="a" variants={{ a: A, b: B }} />{/if}\n'),
    });
    const reason = "the module imports @iterbar/svelte, but a transform after the analysis uses Variants in code the analysis did not read, so its Variants cannot be checked";
    const unread = [{ file: "src/ui.ts", line: 1, slot: null, variants: null, reason }];
    const result = await check("svelte", [iterbar(), reexport]);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual(unread);
    expect(await plainBuildWarnings([svelte(), iterbar(), reexport])).toContain(`src/ui.ts:1:1 (slot not a literal): ${reason}`);
    // The re-export replaces an unused import of Variants the analysis read: as many loads, but not the same ones.
    await write({ "src/ui.ts": 'import { Variants as Unused } from "@iterbar/svelte";\nexport const ready = true;\n' });
    expect(found(await check("svelte", [iterbar(), reexport]))).toEqual(unread);

    // Without the injected load the module passes: its only use of the package is a type. So it does when a later
    // plugin re-exports another of the package's exports, and with the empty import that verbatimModuleSyntax keeps for
    // an inline type specifier, which binds nothing.
    await write({ "src/ui.ts": typeOnly, "src/App.svelte": '<script lang="ts">\n  import { ready } from "./ui";\n</script>\n\n{#if ready}<p>Ready</p>{/if}\n' });
    expect(await check("svelte")).toMatchObject({ passed: true, error: null });
    // The code as the build left it is read from the build's own parse: `</script` in a string, or as a comparison
    // before a regular expression, hides and invents nothing.
    const provider = inject('export { VariantsProvider as Provider } from "@iterbar/svelte";\nexport const html = "</script>";\n'
      + 'export const closes = 0</script/.test("script");');
    expect(await check("svelte", [iterbar(), provider])).toMatchObject({ passed: true, error: null, usages: [] });
    await write({
      "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
      "src/ui.ts": 'import { type Variants as T } from "@iterbar/svelte";\nexport type Slot = typeof T;\nexport const ready = true;\n',
    });
    expect(await check("svelte")).toMatchObject({ passed: true, error: null, usages: [] });
  });

  it("fails closed on a script module when a later transform uses a Variants load the analysis read", async () => {
    // src/ui.ts imports Variants without using it, which the analysis reads as clean. A plugin after it (before esbuild
    // drops the unused import) then puts that import to use, keeping every load of the package: App.svelte renders
    // what it exports, with two variants.
    const rewrite = (change: (code: string) => string): PluginOption => ({
      name: "rewrite-ui",
      enforce: "pre",
      transform: (code, id) => (id.endsWith("/src/ui.ts") ? change(code) : null),
    });
    const localExport = rewrite((code) => `${code}export { Variants as V };\n`);
    const swap = rewrite((code) => code.replace("{ Variants }", "{ Variants as Injected }") + "export { Injected as V };\n");
    await write({
      ...SVELTE_PARTS,
      "src/ui.ts": 'import { Variants } from "@iterbar/svelte";\nexport const ready = true;\n',
      ...svelteApp('<script lang="ts">\n  import { V, ready } from "./ui";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
        + '{#if ready}<V slot="pricing" default="a" variants={{ a: A, b: B }} />{/if}\n'),
    });
    const reason = "the module imports @iterbar/svelte, but a transform after the analysis uses Variants in code the analysis did not read, so its Variants cannot be checked";
    const unread = [{ file: "src/ui.ts", line: 1, slot: null, variants: null, reason }];
    for (const plugin of [localExport, swap]) {
      const result = await check("svelte", [iterbar(), plugin]);
      expect(result).toMatchObject({ passed: false, error: null });
      expect(found(result)).toEqual(unread);
      expect(await plainBuildWarnings([svelte(), iterbar(), plugin])).toContain(`src/ui.ts:1:1 (slot not a literal): ${reason}`);
    }
  });

  it("fails closed on a script module whose code spells </script>", async () => {
    // Read inside a component's module script, the first `</script>` would end it there and the `<script>` after would
    // balance the closing tag, so the re-export on line 2 would be markup text and the module would seem to use nothing.
    await write({
      ...SVELTE_PARTS,
      "src/lib/slot.svelte.ts": 'import { Variants } from "@iterbar/svelte"; // </script>\nexport const Slot = Variants;\n// <script>\n',
      ...svelteApp('<script lang="ts">\n  import { Slot } from "./lib/slot.svelte.ts";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
        + '<Slot slot="pricing" default="a" variants={{ a: A, b: B }} />\n'),
    });
    const result = await check("svelte");
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/lib/slot.svelte.ts", line: 1, slot: null, variants: null, reason: "the module's code contains </script>, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([svelte(), iterbar()])).toContain("src/lib/slot.svelte.ts:1:48 (slot not a literal): the module's code contains </script>");
  });

  it("fails closed on a runtime import through an alias next to a type import by the package's name", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script lang="ts">\n  import type { VariantContent } from "@iterbar/svelte";\n  import { Variants } from "ui";\n'
      + '  import A from "./A.svelte";\n  export const parts: VariantContent[] = [];\n</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A, b: A }} />\n') });
    const result = await check("svelte", [iterbar()], { resolve: { alias: { ui: "@iterbar/svelte" } } });
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([
      expect.objectContaining({ file: "src/App.svelte", variants: null, reason: expect.stringContaining('imports @iterbar/svelte under another name ("ui")') }),
    ]);
  });

  it("fails closed on an import through an alias to another installation of @iterbar/svelte", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "ui";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    const result = await check("svelte", [iterbar()], await secondInstallation("@iterbar/svelte"));
    expect(result.passed).toBe(false);
    expect(result.leftovers).toEqual([
      expect.objectContaining({ file: "src/App.svelte", variants: null, reason: expect.stringContaining('imports @iterbar/svelte under another name ("ui")') }),
    ]);
  });

  it("fails closed on a third-party package that re-exports Variants from @iterbar/svelte", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "ds";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    const config = await reexportingDependency("@iterbar/svelte");
    const result = await check("svelte", [iterbar()], config);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/svelte, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([svelte(), iterbar()], config)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports ds");
  });

  it("fails closed on an external dependency that loads @iterbar/svelte", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "ds";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    await installed({ ds: { peerDependencies: { "@iterbar/svelte": "^0.1.0" } } });
    const result = await check("svelte", [iterbar()], EXTERNAL_DS);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/svelte, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([svelte(), iterbar()], EXTERNAL_DS)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports ds, which loads");
  });

  it("fails closed on an external file of a package that loads @iterbar/svelte, past a nested package.json", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "ds";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    await nestedPackage("ds", "dist", { peerDependencies: { "@iterbar/svelte": "^0.1.0" } });
    const result = await check("svelte", [iterbar()], EXTERNAL_DS_FILES);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports ds, which loads @iterbar/svelte, so its Variants cannot be checked" },
    ]);
    expect(result.passed).toBe(false);
    expect(await plainBuildWarnings([svelte(), iterbar()], EXTERNAL_DS_FILES)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports ds, which loads");
  });

  it("fails closed on an external file outside node_modules under a nameless package.json that loads @iterbar/svelte", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "design";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    const config = await workspaceFolder({ private: true, dependencies: { "@iterbar/svelte": "^0.1.0" } });
    const result = await check("svelte", [iterbar()], config);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([svelte(), iterbar()], config)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports packages/design/dist/index.js, which the build leaves external outside node_modules");
  });

  it("fails closed on an external file outside node_modules of a named package that lists neither package but loads @iterbar/svelte", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "design";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    const config = await workspaceFolder({ name: "design", private: true, type: "module" }, {}, true);
    await write({ "packages/design/dist/bridge.js": "export { Variants } from \"@iterbar/svelte\";\n" });
    const result = await check("svelte", [iterbar()], config);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports packages/design/dist/index.js, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([svelte(), iterbar()], config)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports packages/design/dist/index.js, which the build leaves external outside node_modules");
  });

  it("fails closed on a linked workspace package that the build leaves external by name, whatever its manifest lists", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp('<script>\n  import { Variants } from "design";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
      + '<Variants slot="pricing" default="a" variants={{ a: A, b: B }} />\n') });
    await linkedWorkspacePackage("design", "@iterbar/svelte");
    const result = await check("svelte", [iterbar()], EXTERNAL_DESIGN);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 1, slot: null, variants: null, reason: "the module imports design, which the build leaves external outside node_modules, so its Variants cannot be checked" },
    ]);
    expect(await plainBuildWarnings([svelte(), iterbar()], EXTERNAL_DESIGN)).toContain("src/App.svelte:1:1 (slot not a literal): the module imports design, which the build leaves external outside node_modules");
  });

  it("reads a variants constant only where the markup sees it: not through another binding of its name", async () => {
    await write({
      ...SVELTE_PARTS,
      "src/maps.ts": 'import A from "./A.svelte";\nimport B from "./B.svelte";\nexport const variants = { a: A, b: B };\n',
      "src/Wrap.svelte": "<slot variants={{}} />\n",
      "src/Inner.svelte": `${SVELTE_HEADER}  import Wrap from "./Wrap.svelte";\n  const variants = { a: A };\n</script>\n\n<Wrap let:variants><Variants slot="slotted" default="a" {variants} /></Wrap>\n`,
      ...svelteApp(`${SVELTE_HEADER}  import { variants } from "./maps";\n  import Inner from "./Inner.svelte";\n  function other() {\n    const variants = { a: A };\n    return variants;\n  }\n</script>\n\n`
        + "<Variants slot=\"imported\" default=\"a\" {variants} />\n<Inner />{other()}\n"),
    });
    const result = await check("svelte");
    expect(found(result)).toEqual([
      { file: "src/App.svelte", line: 13, slot: "imported", variants: null, reason: expect.stringContaining("the variable variants") },
      { file: "src/Inner.svelte", line: 9, slot: "slotted", variants: null, reason: expect.stringContaining("the variable variants") },
    ]);
    expect(result.passed).toBe(false);
  });

  it.each([
    ["namespace", 'import * as Iterbar from "@iterbar/svelte";\nexport import V = Iterbar.Variants;\n'],
    ["named", 'import { Variants } from "@iterbar/svelte";\nexport import V = Variants;\n'],
  ])("fails closed on Variants re-exported by a TypeScript import alias of the %s import, in iterbar check and a plain build", async (_, lib) => {
    await write({
      ...SVELTE_PARTS, "src/lib.ts": lib,
      ...svelteApp('<script lang="ts">\n  import { V } from "./lib";\n  import A from "./A.svelte";\n  import B from "./B.svelte";\n</script>\n\n'
        + '<V slot="pricing" default="a" variants={{ a: A, b: B }} />\n'),
    });
    const result = await check("svelte");
    expect(found(result)).toEqual([
      { file: "src/lib.ts", line: 2, slot: null, variants: null, reason: "Variants is used other than as an element" },
    ]);
    expect(result.passed).toBe(false);
    const warnings: string[] = [];
    await build({
      root, configFile: false, logLevel: "silent", plugins: [svelte(), iterbar()], build: BUILD,
      customLogger: {
        info: () => undefined, warn: (message) => warnings.push(message), warnOnce: (message) => warnings.push(message),
        error: () => undefined, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
      },
    });
    expect(warnings.join("\n")).toContain("src/lib.ts:2");
  });

  it("fails closed on any other binding of Variants or of a variants constant's name, and passes uses that are only types", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}  const comps = [A];\n  const later = Promise.resolve(A);\n  const variants = { a: A };\n`
      + "  function pick(Variants: unknown) {\n    const variants = { b: B };\n    return variants;\n  }\n</script>\n\n"
      + "{#each comps as Variants}<p>each</p>{/each}\n{#snippet s(Variants: unknown)}<p>snippet</p>{/snippet}\n"
      + "{#await later then Variants}<p>then</p>{/await}\n<Variants slot=\"pricing\" default=\"a\" {variants} />{pick(0)}\n") });
    const shadowed = await check("svelte");
    expect(found(shadowed)).toEqual([
      { file: "src/App.svelte", line: 8, slot: null, variants: null, reason: "Variants is used other than as an element" },
      { file: "src/App.svelte", line: 14, slot: null, variants: null, reason: "Variants is used other than as an element" },
      { file: "src/App.svelte", line: 15, slot: null, variants: null, reason: "Variants is used other than as an element" },
      { file: "src/App.svelte", line: 16, slot: null, variants: null, reason: "Variants is used other than as an element" },
      { file: "src/App.svelte", line: 17, slot: "pricing", variants: null, reason: expect.stringContaining("the variable variants") },
    ]);
    expect(shadowed.passed).toBe(false);

    await write({ ...SVELTE_PARTS, ...svelteApp('<script lang="ts">\n  import * as Iterbar from "@iterbar/svelte";\n  import { Variants } from "@iterbar/svelte";\n'
      + '  import A from "./A.svelte";\n  type Slot = typeof Variants;\n  let held: Iterbar.Variants | undefined;\n'
      + "  const cast = held as unknown as Iterbar.Variants;\n  const checked = cast satisfies Slot | undefined;\n  export { checked };\n</script>\n\n"
      + '<Variants slot="pricing" default="a" variants={{ a: A }} />\n') });
    const typed = await check("svelte");
    expect(found(typed)).toEqual([{ file: "src/App.svelte", line: 12, slot: "pricing", variants: ["a"], reason: null }]);
    expect(typed.passed).toBe(true);
  });

  it("reads the markup the Svelte compiler receives, after the app's preprocessors", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A }} />\n`) });
    const widen = { markup: ({ content }: { content: string }) => ({ code: content.replace("{{ a: A }}", "{{ a: A, b: B }}") }) };
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [svelte({ preprocess: [widen] }), iterbar()], build: BUILD } });
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([{ file: "src/App.svelte", line: 7, slot: "pricing", variants: ["a", "b"], reason: null }]);
  });

  it("reads the markup after a preprocessor that a later Vite plugin adds, in iterbar check and a plain build", async () => {
    await write({ ...SVELTE_PARTS, ...svelteApp(`${SVELTE_HEADER}</script>\n\n<Variants slot="pricing" default="a" variants={{ a: A }} />\n`) });
    const widen = { name: "widen", api: { sveltePreprocess: { markup: ({ content }: { content: string }) => ({ code: content.replace("{{ a: A }}", "{{ a: A, b: B }}") }) } } };
    const result = await check("svelte", [iterbar(), widen]);
    expect(result.passed).toBe(false);
    expect(found(result)).toEqual([{ file: "src/App.svelte", line: 7, slot: "pricing", variants: ["a", "b"], reason: null }]);
    const warnings: string[] = [];
    await build({
      root, configFile: false, logLevel: "silent", plugins: [svelte(), iterbar(), widen], build: BUILD,
      customLogger: {
        info: () => undefined, warn: (message) => warnings.push(message), warnOnce: (message) => warnings.push(message),
        error: () => undefined, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
      },
    });
    expect(warnings.join("\n")).toContain("src/App.svelte:7:1 pricing: a, b");
  });
});

describe("iterbar check without the analysis", () => {
  it("fails when no build used the Iterbar plugin", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", []);
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("fails when the Iterbar plugin applies to none of the built environments", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    const result = await check("react", [{ ...iterbar(), applyToEnvironment: () => false }]);
    expect(result).toMatchObject({ passed: false, usages: [], error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("requires the client and SSR environments of an app builder to be analysed separately", async () => {
    const config: InlineConfig = {
      builder: {
        async buildApp(builder) {
          await builder.build(builder.environments.client!);
          await builder.build(builder.environments.ssr!);
        },
      },
      environments: { ssr: { build: { rollupOptions: { input: join(root, "src/server.ts") } } } },
    };
    const app = (variants: string) => reactApp(
      `${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ ${variants} }} />;\n`,
    );
    await write({ ...app("a: A, b: B"), "src/server.ts": "export const value = 1;\n" });
    const missingClient = await check("react", [{ ...iterbar(), applyToEnvironment: (env) => env.name === "ssr" }], config);
    expect(missingClient).toMatchObject({ passed: false, error: expect.stringContaining('"client" environment'), usages: [] });

    const leftovers = await check("react", [iterbar()], config);
    expect(leftovers).toMatchObject({ passed: false, error: null });
    expect(leftovers.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);

    await write(app("a: A"));
    const clean = await check("react", [iterbar()], config);
    expect(clean).toMatchObject({ passed: true, error: null, leftovers: [] });
  });

  it("checks only the environments that buildApp actually builds", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", [{ ...iterbar(), applyToEnvironment: (env) => env.name === "client" }], {
      builder: { async buildApp(builder) { await builder.build(builder.environments.client!); } },
    });
    expect(result).toMatchObject({ passed: true, error: null, leftovers: [] });
  });

  it("scopes a component loaded by an early buildStart hook to the checked build", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const preload: Plugin = {
      name: "preload-component",
      buildStart: {
        order: "pre",
        sequential: true,
        async handler() {
          await this.load({ id: join(root, "src/App.tsx") });
        },
      },
    };
    const result = await check("react", [preload, iterbar()]);
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
  });

  it("keeps concurrent environments' compiler analysis independent", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    let reached!: () => void;
    const atClientEnd = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const finishClient = new Promise<void>((resolve) => { release = resolve; });
    const clientFirst: Plugin = {
      name: "check-different-code-in-each-environment",
      transform: {
        order: "pre",
        handler(code, id) {
          if (this.environment.name === "ssr" && id === join(root, "src/App.tsx")) return code.replace("a: A, b: B", "a: A");
        },
      },
      buildEnd: {
        order: "pre",
        sequential: true,
        async handler(error) {
          if (this.environment.name !== "client" || error) return;
          reached();
          await finishClient;
        },
      },
    };
    const result = await check("react", [clientFirst, iterbar()], {
      builder: {
        async buildApp(builder) {
          const client = builder.build(builder.environments.client!);
          try {
            await Promise.race([atClientEnd, client.then(() => { throw new Error("client did not reach buildEnd"); })]);
            await builder.build(builder.environments.ssr!);
          } finally {
            release();
            await client;
          }
        },
      },
      environments: { ssr: { build: { rollupOptions: { input: join(root, "src/App.tsx") } } } },
    });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it.each(["replace", "prepend", "remove"] as const)("uses the plugins an app builder selects immediately before building (%s)", async (selection) => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", [iterbar()], {
      builder: {
        async buildApp(builder) {
          const environment = builder.environments.client!;
          if (selection === "prepend") {
            (environment.plugins as Plugin[]).unshift(addSecondVariant());
          } else {
            environment.config.plugins = [addSecondVariant(), ...environment.config.plugins];
            if (selection === "remove") {
              const plugins = environment.plugins as Plugin[];
              await Promise.resolve();
              plugins.splice(0, 1);
            }
          }
          await builder.build(environment);
        },
      },
    });
    const removed = selection === "remove";
    expect(result).toMatchObject({ passed: removed, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: removed ? ["a"] : ["a", "b"] }]);
  });

  it("keeps a user plugin that shares the tracker name", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", [{ ...addSecondVariant(), name: "iterbar:check-build" }, iterbar()]);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it.each([false, true])("leaves a matching user plugin name available to Rollup options hooks (frozen list: %s)", async (fixedList) => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const transform = { ...addSecondVariant(), name: "iterbar:check-build" };
    const removeFirst: Plugin = {
      name: "filter-first-match",
      options(options) {
        const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
        const match = plugins.find((plugin) => plugin && "name" in plugin && plugin.name === transform.name);
        return { ...options, plugins: plugins.filter((plugin) => plugin !== match) };
      },
    };
    const result = await check("react", fixedList ? [removeFirst, iterbar()] : [transform, removeFirst, iterbar()], {
      build: fixedList ? {
        ...BUILD,
        createEnvironment(name, config) {
          const environment = new BuildEnvironment(name, config);
          Object.defineProperty(environment, "plugins", { value: Object.freeze([...environment.plugins, transform]) });
          return environment;
        },
      } : BUILD,
    });
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
  });

  it("forwards a custom environment's inherited plugin setter", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    class SelectableEnvironment extends BuildEnvironment {
      override get plugins(): BuildEnvironment["plugins"] {
        return this.config.plugins;
      }
      override set plugins(plugins: BuildEnvironment["plugins"]) {
        this.config.plugins = plugins;
      }
    }
    let selected: SelectableEnvironment | undefined;
    const result = await check("react", [iterbar()], {
      build: { ...BUILD, createEnvironment: (name, config) => new SelectableEnvironment(name, config) },
      builder: {
        async buildApp(builder) {
          const environment = builder.environments.client!;
          if (!(environment instanceof SelectableEnvironment)) throw new Error("unexpected environment type");
          environment.plugins = [addSecondVariant(), ...environment.plugins];
          selected = environment;
          await builder.build(environment);
        },
      },
    });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
    selected!.plugins = [];
    expect(selected!.plugins).toEqual([]);
  });

  it("lets later Rollup options hooks filter the plugin list by name", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const disabled = addSecondVariant();
    const filter: Plugin = {
      name: "filter-transforms",
      options(options) {
        const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
        return { ...options, plugins: plugins.filter((plugin) => !(plugin && "name" in plugin && plugin.name === disabled.name)) };
      },
    };
    const result = await check("react", [disabled, filter, iterbar()]);
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
  });

  it("tracks a build once when an options hook wraps plugins in a promise", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const wrapPlugins: Plugin = {
      name: "promise-wrapped-plugins",
      options: {
        order: "pre",
        handler(options) {
          return { ...options, plugins: Promise.resolve(options.plugins) };
        },
      },
    };
    const result = await check("react", [wrapPlugins, iterbar()]);
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
  });

  it("reports a rejected plugin promise while a sibling promise is pending", async () => {
    await write(reactApp("export const App = () => <p>ready</p>;\n"));
    let release!: () => void;
    const pending = new Promise<null>((resolve) => { release = () => resolve(null); });
    const wrapPlugins: Plugin = {
      name: "reject-one-plugin",
      options: {
        order: "pre",
        handler(options) {
          return { ...options, plugins: [options.plugins, pending, Promise.reject(new Error("plugin preparation failed"))] };
        },
      },
    };
    try {
      const result = await check("react", [wrapPlugins, iterbar()]);
      expect(result).toMatchObject({ passed: false, error: expect.stringContaining("plugin preparation failed") });
    } finally {
      release();
    }
  });

  it.each([false, true])("never trusts a cached transform (cache restored by a later hook: %s)", async (restoreCache) => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const require = createRequire(import.meta.url);
    const { rollup } = createRequire(require.resolve("vite"))("rollup") as typeof Rollup;
    const input = join(root, "src/App.tsx");
    const previous = await rollup({
      input,
      plugins: [{ name: "seed-cache", transform: () => 'export const App = () => "cached";' }],
    });
    const preferCache: Plugin = {
      name: "prefer-cached-output",
      options(options) {
        const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
        const preferCachedModule: Rollup.Plugin = {
          name: "reuse-cached-module",
          shouldTransformCachedModule: { order: "pre", handler: () => false },
        };
        return {
          ...options,
          cache: restoreCache ? previous.cache : options.cache,
          plugins: [preferCachedModule, ...plugins],
        };
      },
    };
    try {
      const result = await check("react", [iterbar(), preferCache], {
        build: { ...BUILD, rollupOptions: { ...BUILD.rollupOptions, input, cache: previous.cache } },
      });
      if (restoreCache) {
        expect(result).toMatchObject({ passed: false, error: expect.stringContaining("cannot analyse a cached transform") });
      } else {
        expect(result).toMatchObject({ passed: true, error: null });
        expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
      }
    } finally {
      await previous.close();
    }
  });

  it.each([
    { state: "frozen", lock: Object.freeze },
    { state: "sealed", lock: Object.seal },
  ])("accepts a custom environment whose one-shot build options are $state", async ({ lock }) => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", [iterbar()], {
      build: {
        ...BUILD,
        createEnvironment(name, config) {
          const environment = new BuildEnvironment(name, config);
          lock(environment.config.build);
          return environment;
        },
      },
    });
    expect(result).toMatchObject({ passed: true, error: null });
  });

  it("keeps a builder's watch setting for ordinary builds after the check", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    let rebuild: (() => ReturnType<typeof build>) | undefined;
    const result = await check("react", [iterbar()], {
      builder: {
        async buildApp(builder) {
          const environment = builder.environments.client!;
          environment.config.build.watch = {};
          await builder.build(environment);
          rebuild = () => builder.build(environment);
        },
      },
    });
    expect(result).toMatchObject({ passed: true, error: null });
    const output = await rebuild!();
    try {
      expect(output).toHaveProperty("close");
    } finally {
      if ("close" in output) await output.close();
    }
  });

  it("suppresses watch for both checks when they share effective build options", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    let shared: BuildEnvironment["config"]["build"] | undefined;
    const shareOptions: Plugin = {
      name: "share-build-options",
      configResolved(config) {
        const client = config.environments.client!;
        if (!shared) {
          shared = client.build;
          shared.watch = {};
        }
        client.build = shared;
      },
    };
    const result = await check("react", [iterbar(), shareOptions], {
      builder: {
        async buildApp(builder) {
          const environment = builder.environments.client!;
          await builder.build(environment);
          const nested = await check("react", [iterbar(), shareOptions]);
          if (!nested.passed) throw new Error(nested.report);
          await builder.build(environment);
        },
      },
    });
    expect(result).toMatchObject({ passed: true, error: null });
    expect(shared?.watch).toEqual({});
  });

  it("preserves the factory receiver and a frozen plugin list", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const frozenPlugins: Plugin = {
      name: "freeze-config-plugins",
      configResolved: { order: "pre", handler(config) { Object.freeze(config.plugins); } },
    };
    const result = await check("react", [frozenPlugins, iterbar()], {
      build: {
        ...BUILD,
        outDir: "custom-output",
        createEnvironment(name, config) {
          if (this.outDir !== "custom-output") throw new Error("wrong factory receiver");
          const environment = new BuildEnvironment(name, config);
          Object.defineProperty(environment, "plugins", { value: Object.freeze([addSecondVariant(), ...environment.plugins]) });
          return environment;
        },
      },
    });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it("enrolls a build after a custom builder replaces its plugin list", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const result = await check("react", [iterbar()], {
      build: {
        ...BUILD,
        createEnvironment(name, config) {
          const environment = new BuildEnvironment(name, config);
          Object.defineProperty(environment, "plugins", { value: environment.plugins, writable: true });
          return environment;
        },
      },
      builder: {
        async buildApp(builder) {
          const environment = builder.environments.client!;
          const plugins = environment.plugins.filter((plugin) => !(CHECK_BUILD_TRACKER in plugin));
          Object.defineProperty(environment, "plugins", { value: Object.freeze([addSecondVariant(), ...plugins]) });
          await builder.build(environment);
        },
      },
    });
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it("requires Iterbar even if an app builder only delegates to a private child build", async () => {
    await write({ "src/child.ts": "export const child = true;\n" });
    const result = await check("react", [], {
      builder: {
        async buildApp(builder) {
          for (const name of Object.keys(builder.environments)) delete builder.environments[name];
          await build({
            root, configFile: false, logLevel: "silent",
            build: { ...BUILD, rollupOptions: { input: join(root, "src/child.ts") } },
          });
        },
      },
    });
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("checks a browser app with a Vite-bundled web worker", async () => {
    await write({
      "index.html": '<script type="module" src="/src/main.ts"></script>',
      "src/main.ts": 'import Worker from "./worker?worker"; new Worker();\n',
      "src/worker.ts": "self.postMessage('ready');\n",
    });
    const workerOptions: Plugin = {
      name: "conditional-worker-plugins",
      options: {
        order: "pre",
        handler(options) {
          return { ...options, plugins: [options.plugins, null, Promise.resolve([false])] };
        },
      },
    };
    const result = await check("react", [iterbar()], { worker: { plugins: () => [workerOptions] } });
    expect(result).toMatchObject({ passed: true, error: null, leftovers: [] });
  });

  it.each(["tracker", "fallback", "both"] as const)("scopes a web worker component loaded by an early buildStart hook (%s)", async (tracking) => {
    await write({
      ...reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`),
      "index.html": '<script type="module" src="/src/main.ts"></script>',
      "src/main.ts": 'import Worker from "./worker?worker"; new Worker();\n',
      "src/worker.ts": 'import { App } from "./App"; self.postMessage(App.name);\n',
    });
    let removed: Rollup.InputPluginOption;
    const preload: Plugin = {
      name: "preload-worker-component",
      options: {
        order: "pre",
        handler(options) {
          if (tracking === "tracker") return;
          const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
          removed = plugins.find((plugin) => plugin && CHECK_BUILD_TRACKER in plugin);
          return { ...options, plugins: plugins.filter((plugin) => plugin !== removed) };
        },
      },
      buildStart: {
        order: "pre",
        sequential: true,
        async handler() {
          await this.load({ id: join(root, "src/App.tsx") });
        },
      },
    };
    const restore: Plugin = {
      name: "restore-worker-tracker",
      options(options) {
        if (tracking !== "both" || !removed) return;
        const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
        return { ...options, plugins: [...plugins, removed] };
      },
    };
    const result = await check("react", [iterbar()], {
      worker: {
        plugins: () => [react(), preload, iterbar(), restore],
        rollupOptions: { external: [/^@iterbar\//] },
      },
    });
    expect(result).toMatchObject({ passed: true, error: null });
    expect(result.usages).toMatchObject([{ slot: "pricing", variants: ["a"] }]);
  });

  it("fails when the build fails", async () => {
    await write(reactApp("export const App = () => <p>;\n"));
    const result = await check("react");
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("the build failed") });
  });
});

describe("iterbar check next to other builds in the process", () => {
  /** A check paused before publishing analysis while another build of the same app runs. */
  async function checkAround(other: () => Promise<string>, plugins: PluginOption[] = []): Promise<{ result: CheckResult; warnings: string }> {
    let started!: () => void;
    const paused = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    const pause: PluginOption = {
      name: "pause",
      buildEnd: {
        order: "pre",
        sequential: true,
        async handler() {
          started();
          await resumed;
        },
      },
    };
    const checking = check("react", [...plugins, pause]);
    try {
      await Promise.race([paused, checking.then((result) => { throw new Error(result.report); })]);
      const warnings = await other().finally(release);
      return { result: await checking, warnings };
    } finally {
      release();
    }
  }

  it("fails a check whose build has no iterbar() while another build with iterbar() runs", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const { result, warnings } = await checkAround(() => plainBuildWarnings([react(), iterbar()]));
    expect(warnings).not.toContain("Variants");
    expect(result).toMatchObject({ passed: false, usages: [], error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  function emptyEntry(): InlineConfig {
    return { build: { ...BUILD, rollupOptions: { ...BUILD.rollupOptions, input: join(root, "src/empty.ts") } } };
  }

  async function writeChildSlot(extraImport = ""): Promise<void> {
    await write({
      ...reactApp(`${extraImport}${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`),
      "src/empty.ts": "export const empty = true;\n",
    });
  }

  function childBuilder(sealedPlugins: boolean, extraPlugins: PluginOption[] = []) {
    return createBuilder({
      root, configFile: false, logLevel: "silent", plugins: [react(), iterbar(), ...extraPlugins],
      build: {
        ...BUILD,
        createEnvironment(name, config) {
          const environment = new BuildEnvironment(name, config);
          if (sealedPlugins) Object.defineProperty(environment, "plugins", { value: Object.freeze([...environment.plugins]) });
          return environment;
        },
      },
    }, true);
  }

  it.each([false, true])("collects a pre-created child builder (sealed plugin list: %s)", async (sealedPlugins) => {
    await writeChildSlot();
    const child = await childBuilder(sealedPlugins);
    const secondary: Plugin = {
      name: "use-existing-builder",
      async closeBundle() {
        await child.build(child.environments.client!);
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it("checks a pre-created child even when Iterbar is excluded from its environment", async () => {
    await writeChildSlot();
    const child = await createBuilder({
      root, configFile: false, logLevel: "silent",
      plugins: [react(), { ...iterbar(), applyToEnvironment: () => false }],
      build: BUILD,
    }, true);
    const secondary: Plugin = {
      name: "build-unanalysed-child",
      async closeBundle() {
        await child.build(child.environments.client!);
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("preserves an in-place plugin addition on first access to a pre-created child", async () => {
    await writeChildSlot();
    const child = await createBuilder({ root, configFile: false, logLevel: "silent", ...emptyEntry() }, true);
    const secondary: Plugin = {
      name: "extend-pre-created-child",
      async closeBundle() {
        const environment = child.environments.client!;
        (environment.plugins as Plugin[]).push({
          name: "add-iterbar-import",
          transform(code, id) {
            if (id === join(root, "src/empty.ts")) return code + '\nimport { Variants } from "@iterbar/react"; console.log(Variants);';
          },
        });
        await child.build(environment);
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not use the Iterbar Vite plugin") });
  });

  it("removes the last user plugin on first access to a pre-created child", async () => {
    await writeChildSlot();
    const child = await createBuilder({ root, configFile: false, logLevel: "silent", ...emptyEntry() }, true);
    const environment = child.environments.client!;
    const last: Plugin = {
      name: "add-iterbar-import",
      transform(code, id) {
        if (id === join(root, "src/empty.ts")) return code + '\nimport { Variants } from "@iterbar/react"; console.log(Variants);';
      },
    };
    const userPlugins = [...environment.plugins, last];
    environment.config.plugins = userPlugins;
    const expected = [...userPlugins];
    const secondary: Plugin = {
      name: "trim-pre-created-child",
      async closeBundle() {
        const plugins = environment.plugins as Plugin[];
        expect(plugins).toBe(userPlugins);
        expect(plugins.length).toBe(expected.length);
        expect([...plugins]).toEqual(expected);
        expect(plugins.pop()).toBe(last);
        await child.build(environment);
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: true, error: null, usages: [] });
  });



  it("collects a build that a plugin of the check's build starts with its own config, as SvelteKit's client build", async () => {
    await writeChildSlot();
    const secondary: PluginOption = {
      name: "secondary-build",
      async closeBundle() {
        await build({ root, configFile: false, logLevel: "silent", plugins: [react(), iterbar()], build: BUILD });
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a", "b"], reason: null }]);
  });

  it.each([
    { entry: "index.html", problem: '"client" environment did not use the Iterbar Vite plugin' },
    { entry: "src/empty.ts", problem: null },
  ])("analyses a child with a private config and $entry input", async ({ entry, problem }) => {
    await writeChildSlot();
    const secondary: PluginOption = {
      name: "child-with-private-config",
      async closeBundle() {
        await build({
          root, configFile: false, logLevel: "silent", plugins: [react()],
          build: { ...BUILD, rollupOptions: { ...BUILD.rollupOptions, input: join(root, entry) } },
        });
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: problem === null, error: problem && expect.stringContaining(problem) });
  });

  it("waits for a build that a plugin of the check's build starts with build.watch, which builds once", async () => {
    await writeChildSlot();
    const outputs: unknown[] = [];
    const restoreWatch: PluginOption = {
      name: "restore-watch-after-resolution",
      async configResolved(config) {
        await Promise.resolve();
        config.environments.client!.build.watch = {};
      },
    };
    const secondary: PluginOption = {
      name: "secondary-watch-build",
      async closeBundle() {
        outputs.push(await build({ root, configFile: false, logLevel: "silent", plugins: [react(), iterbar(), restoreWatch], build: { ...BUILD, watch: {} } }));
      },
    };
    try {
      const result = await check("react", [iterbar(), secondary], emptyEntry());
      expect(result).toMatchObject({ passed: false, error: null });
      expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a", "b"], reason: null }]);
      // A watching build returns a watcher (with `close`) before it compiles; a build that ran once returns its output.
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).not.toHaveProperty("close");
    } finally {
      for (const output of outputs) await (output as { close?: () => Promise<void> }).close?.();
    }
  });

  it("cannot fall back to watch if custom environment initialization replaces the build options", async () => {
    await writeChildSlot();
    class WatchEnvironment extends BuildEnvironment {
      override async init() {
        this.config.build = { ...this.config.build, watch: {} };
      }
    }
    const replaceFactory: Plugin = {
      name: "replace-resolved-factory",
      async configResolved(config) {
        await Promise.resolve();
        config.build.createEnvironment = (name, resolved) => new WatchEnvironment(name, resolved);
      },
    };
    const secondary: PluginOption = {
      name: "child-with-custom-environment",
      async closeBundle() {
        const output = await build({
          root, configFile: false, logLevel: "silent", plugins: [react(), iterbar(), replaceFactory],
          build: BUILD,
        });
        if ("close" in output) {
          await output.close();
          throw new Error("child returned a watcher");
        }
      },
    };
    const result = await check("react", [iterbar(), secondary], emptyEntry());
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result.leftovers).toMatchObject([{ slot: "pricing", variants: ["a", "b"] }]);
  });

  it.each([
    { firstBuild: "succeeds", failure: null, expectedWatch: [false, true] },
    { firstBuild: "rejects its output before Rollup", failure: "output", expectedWatch: [true] },
    { firstBuild: "rejects its input before reading the plugins", failure: "input", expectedWatch: [true] },
  ])("keeps a resumed child to one build when its first build $firstBuild", async ({ failure, expectedWatch }) => {
    await writeChildSlot();
    let reached!: () => void;
    const initializing = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    class PausedEnvironment extends BuildEnvironment {
      override async init() {
        this.config.build = { ...this.config.build, watch: {} };
        reached();
        await resumed;
      }
    }
    let child: Promise<boolean[]> | undefined;
    const secondary: Plugin = {
      name: "detach-child-during-initialization",
      async closeBundle() {
        child = createBuilder({
          root, configFile: false, logLevel: "silent", plugins: [react(), iterbar()],
          build: { ...BUILD, createEnvironment: (name, config) => new PausedEnvironment(name, config) },
        }, true).then(async (builder) => {
          const watched: boolean[] = [];
          const environment = builder.environments.client!;
          const options = environment.config.build;
          await Promise.resolve();
          if (failure) {
            const { rollupOptions, cssCodeSplit } = options;
            options.rollupOptions = failure === "output"
              ? { ...rollupOptions, output: { file: join(root, "invalid.js") } }
              : { ...rollupOptions, input: join(root, "invalid.css") };
            if (failure === "input") options.cssCodeSplit = false;
            try {
              await expect(builder.build(environment)).rejects.toThrow(failure === "output" ? "rollupOptions.output.file" : "should not include CSS files");
            } finally {
              options.rollupOptions = rollupOptions;
              options.cssCodeSplit = cssCodeSplit;
            }
          }
          for (let attempt = 0; attempt < expectedWatch.length; attempt += 1) {
            const output = await builder.build(environment);
            const watching = "close" in output;
            watched.push(watching);
            if (watching) await output.close();
          }
          return watched;
        });
        await Promise.race([initializing, child.then(() => { throw new Error("child did not enter initialization"); })]);
      },
    };
    let watched: boolean[] | undefined;
    try {
      const result = await check("react", [iterbar(), secondary], emptyEntry());
      expect(result).toMatchObject({
        passed: false,
        error: expect.stringContaining("did not finish initialization before the check returned"),
        usages: [],
      });
    } finally {
      release();
      watched = await child;
    }
    expect(watched).toEqual(expectedWatch);
  });

  it.each([false, true])("reports a detached child paused in Rollup options (pre-created: %s)", async (preCreated) => {
    await writeChildSlot();
    let reached!: () => void;
    const inOptions = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    const pause: Plugin = {
      name: "pause-child-options",
      options: {
        order: "pre",
        async handler() {
          reached();
          await resumed;
        },
      },
    };
    const builder = preCreated ? await childBuilder(true, [pause]) : undefined;
    let child: Promise<unknown> | undefined;
    const secondary: Plugin = {
      name: "detach-child-in-options",
      async closeBundle() {
        child = builder ? builder.build(builder.environments.client!) : plainBuildWarnings([pause, react(), iterbar()]);
        await Promise.race([inOptions, child.then(() => { throw new Error("child did not reach options"); })]);
      },
    };
    try {
      const result = await check("react", [iterbar(), secondary], emptyEntry());
      expect(result).toMatchObject({
        passed: false,
        error: expect.stringContaining("child build's \"client\" environment build did not finish"),
        usages: [],
      });
    } finally {
      release();
      await child;
    }
  });

  it("reports a child that is still resolving during analysis and leaves its warning with that build", async () => {
    await writeChildSlot('import "virtual:pause-analysis";\n');
    let resolving!: () => void;
    const entered = new Promise<void>((resolve) => { resolving = resolve; });
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    let analysing = false;
    const pause: PluginOption = {
      name: "pause-child-analysis",
      async resolveId(id) {
        if (id !== "virtual:pause-analysis") return;
        if (analysing) {
          resolving();
          await resumed;
        }
        return "\0virtual:pause-analysis";
      },
      load(id) {
        if (id === "\0virtual:pause-analysis") return "console.log('pause analysis');";
      },
      buildEnd: { order: "pre", handler() { analysing = true; } },
    };

    let child: Promise<string> | undefined;
    let collector: CheckCollector | null = null;
    const secondary: PluginOption = {
      name: "detach-child-during-analysis",
      async closeBundle() {
        collector = activeCheck();
        child = plainBuildWarnings([react(), iterbar(), pause]);
        await Promise.race([entered, child.then(() => { throw new Error("child did not pause during analysis"); })]);
      },
    };
    try {
      const result = await check("react", [iterbar(), secondary], emptyEntry());
      expect(result).toMatchObject({ passed: false, error: expect.stringContaining("did not finish before the check returned"), usages: [] });
      expect(collector).toMatchObject({ closed: true });
      const before = structuredClone(result);
      release();
      expect(await child).toContain("pricing: a, b");
      expect(result).toEqual(before);
      expect(collector).toMatchObject({ usages: new Map() });
    } finally {
      release();
      await child;
    }
  });

  it("leaves a build that a plugin's callback starts after the check returned to that build, which still warns", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    let returned!: () => void;
    const checkReturned = new Promise<void>((resolve) => { returned = resolve; });
    let later: Promise<string> | undefined;
    const schedule: PluginOption = {
      name: "build-later",
      closeBundle() {
        // Scheduled in the check's scope, run once the check has returned.
        later = checkReturned.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).then(() => plainBuildWarnings([react(), iterbar()]));
      },
    };
    const result = await check("react", [iterbar(), schedule]);
    const before = structuredClone(result);
    returned();
    expect(later).toBeDefined();
    const warnings = await later!;
    expect(warnings).toContain("src/App.tsx:4:26 pricing: a, b");
    expect(result).toEqual(before);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a", "b"], reason: null }]);
  });

  it("keeps concurrent analysis separate even when both builds reuse the same Iterbar plugin", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A }} />;\n`));
    const shared = iterbar();
    const { result, warnings } = await checkAround(() => plainBuildWarnings([addSecondVariant(), react(), shared]), [shared]);
    expect(warnings).toContain("pricing: a, b");
    expect(result).toMatchObject({ passed: true, error: null });
    expect(found(result)).toEqual([{ file: "src/App.tsx", line: 4, slot: "pricing", variants: ["a"], reason: null }]);
  });

  it("leaves another build's usages to that build, which still warns about them", async () => {
    await write(reactApp(`${REACT_HEADER}export const App = () => <Variants slot="pricing" default="a" variants={{ a: A, b: B }} />;\n`));
    const { result, warnings } = await checkAround(() => plainBuildWarnings([react(), iterbar()]));
    expect(warnings).toContain("src/App.tsx:4:26 pricing: a, b");
    expect(result).toMatchObject({ passed: false, usages: [], error: expect.stringContaining("did not use the Iterbar Vite plugin") });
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

  it("warns again about a slot that became a leftover again in a watch rebuild, and forgets removed modules", () => {
    const analysis = new VariantsAnalysis();
    const source = { path: root, real: root };
    const file = join(root, "src/App.svelte");
    const component = (variants: string) => '<script>\n  import { Variants } from "@iterbar/svelte";\n  import A from "./A.svelte";\n</script>\n'
      + `<Variants slot="pricing" default="a" variants={{ ${variants} }} />\n`;
    const counts: number[] = [];
    const rebuild = async (variants: string | null) => {
      const warnings: string[] = [];
      if (variants !== null) {
        analysis.transform(component(variants), file, source, () => parser);
        analysis.svelteComponent(component(variants), file, source, parser);
      }
      const graph = { ids: variants === null ? [] : [file], importsOf: () => [], astOf: () => null, codeOf: () => null, isExternal: () => false, resolve: async () => null, builtins: [] };
      await analysis.finish(source, graph, (message) => warnings.push(message));
      counts.push(warnings.length);
    };
    return (async () => {
      for (const variants of ["a: A, b: A", "a: A", "a: A, b: A", null, "a: A, b: A"]) await rebuild(variants);
      expect(counts).toEqual([1, 0, 1, 0, 1]);
    })();
  });

  it("reads an external dependency's manifests again in each build of one plugin instance", async () => {
    const analysis = new VariantsAnalysis();
    const source = { path: root, real: root };
    const file = join(root, "src/App.tsx");
    const graph = { ids: [file], importsOf: () => ["ds"], astOf: () => null, codeOf: () => null, isExternal: (id: string) => id === "ds", resolve: async () => null, builtins: [] };
    const rebuild = async () => {
      const warnings: string[] = [];
      await analysis.finish(source, graph, (message) => warnings.push(message));
      return warnings.join("\n");
    };
    await installed({ ds: {} });
    expect(await rebuild()).toBe("");
    await installed({ ds: { peerDependencies: { "@iterbar/react": "^0.1.0" } } });
    expect(await rebuild()).toContain("src/App.tsx:1:1 (slot not a literal): the module imports ds, which loads @iterbar/react");
  });
});
