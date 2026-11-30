import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import { sourcePath, type SourceRoot } from "../source/location.js";
import { REACT_PACKAGE, reactVariantsPlugin } from "./react.js";
import { SVELTE_PACKAGE, svelteScriptVariants, svelteUsages, svelteVariants, type SvelteParser } from "./svelte.js";
import { activeCollector, describeUsage, isLeftover, literalString, usageKey, type Node, type VariantsUsage } from "./usage.js";

type BabelPlugin = (babel: { readonly types: typeof BabelTypes }) => PluginObj<PluginPass>;

/** A Babel options object as `@vitejs/plugin-react` passes it to `api.reactBabel`. */
interface BabelOptions {
  plugins: unknown[];
}

/** The module graph as a build's `buildEnd` reads it. */
export interface ModuleGraph {
  readonly ids: Iterable<string>;
  /** The ids a module's compiled code imports, statically or dynamically. */
  readonly importsOf: (id: string) => readonly string[];
  /** The parsed compiled code of a module (Rollup's ESTree AST), or null. */
  readonly astOf: (id: string) => unknown;
  /** What `source` imported from `importer` resolves to, or null. */
  readonly resolve: (source: string, importer: string) => Promise<string | null>;
}

/** The specifiers the compiled code of a module imports, re-exports from or loads with a literal `import()`. */
function importSources(ast: unknown): Set<string> {
  const sources = new Set<string>();
  const pending = [ast];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== "object" || node === null) continue;
    if (Array.isArray(node)) {
      pending.push(...node as unknown[]);
      continue;
    }
    const { type, source } = node as { type?: unknown; source?: unknown };
    const name = type === "ImportDeclaration" || type === "ExportNamedDeclaration" || type === "ExportAllDeclaration" || type === "ImportExpression"
      ? literalString(source as Node | null) : null;
    if (name !== null) sources.add(name);
    pending.push(...Object.values(node));
  }
  return sources;
}

/** How many usages a warning lists before it counts the rest. */
const MAX_LISTED = 10;

/** A script module by its id, as Vite compiles it: `App.tsx`, `App.tsx?x`, an inline script `index.html?html-proxy&index=0.js`. */
const SCRIPT = /\.[cm]?[jt]sx?$/;
/** Imports of a module as text or a URL (`?raw`, `?url`, `?inline`), which run none of it. */
const NOT_CODE_QUERY = /[?&](?:raw|url|inline)(?:[&=]|$)/;

const PACKAGES: readonly string[] = [REACT_PACKAGE, SVELTE_PACKAGE];

/** One usage of a location: the union of every compiled module's usage there (a file compiled with two queries). */
function merge(a: VariantsUsage | undefined, b: VariantsUsage): VariantsUsage {
  if (!a || a.variants === null) return a ?? b;
  if (b.variants === null) return b;
  return { ...a, variants: [...new Set([...a.variants, ...b.variants])] };
}

/** Whether module `id` is a file in a `node_modules` directory. */
function inNodeModules(id: string): boolean {
  return id.split("?")[0]!.split(/[\\/]/).includes("node_modules");
}

/**
 * The path a module is reported under: relative to the project root, `../`-relative when the build compiles it from
 * outside the root (a sibling workspace package), or the id itself for a virtual module. Its query is dropped. Null for
 * a third-party module in a `node_modules` directory, which the analysis does not read.
 */
export function analysisPath(root: SourceRoot, id: string): string | null {
  const path = id.split("?")[0]!;
  if (inNodeModules(path)) return null;
  if (!isAbsolute(path) || path.includes("\0")) return path.replaceAll("\0", "");
  return sourcePath(root, path) ?? relative(root.path, path).split(sep).join("/");
}

/**
 * The plugin's analysis mode, in `vite build`: it records every `Variants` usage of the project's source that the
 * framework compilers read (Svelte components and script modules through the app's `svelte/compiler`, React modules
 * through `@vitejs/plugin-react`'s Babel pass), modules outside the project root and with a query included. A usage
 * whose variants cannot be read statically counts as more than one variant, and so does a module that loads either
 * package in a way the analysis does not read. Under `iterbar check` the usages go to the check; a plain build warns
 * about slots that still have more than one variant. Nothing in the bundle changes.
 */
export class VariantsAnalysis {
  /** Each compiled module's usages, by module id; replaced when the module compiles again (a watch rebuild). */
  readonly #usages = new Map<string, VariantsUsage[]>();
  /** The modules an analysis read, with the packages whose imports it read there by their own name. */
  readonly #read = new Map<string, Set<string>>();
  /** React-capable modules that name `@iterbar/react`, by module id, with their path, until the Babel pass reads them. */
  readonly #pending = new Map<string, string>();
  /** The name of the package each directory belongs to (its nearest `package.json` with a name), or null. */
  readonly #packageNames = new Map<string, string | null>();
  /** Per build environment, the leftover locations its last build warned about. */
  readonly #warned = new Map<string, Set<string>>();

  /** A build that uses the plugin started: `iterbar check` counts it, to know the analysis ran. */
  start(): void {
    const collector = activeCollector();
    if (collector) collector.builds += 1;
  }

  /**
   * The package (`@iterbar/react` or `@iterbar/svelte`) a resolved module id belongs to, from any installation: a file
   * whose nearest named `package.json` names it, or an external import left by its name. Null for any other module.
   */
  packageOf(id: string): string | null {
    const bare = PACKAGES.find((name) => id === name || id.startsWith(`${name}/`));
    if (bare !== undefined) return bare;
    const path = id.split("?")[0]!.replace(/^\0/, "");
    if (!isAbsolute(path)) return null;
    const name = this.#packageName(dirname(path));
    return name !== null && PACKAGES.includes(name) ? name : null;
  }

  #packageName(directory: string): string | null {
    const known = this.#packageNames.get(directory);
    if (known !== undefined) return known;
    let name: string | null = null;
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      const field = typeof manifest === "object" && manifest !== null ? (manifest as { name?: unknown }).name : undefined;
      if (typeof field === "string") name = field;
    } catch {
      // No package.json here, or one that cannot be read: the package is the parent directory's.
    }
    const parent = dirname(directory);
    if (name === null && parent !== directory) name = this.#packageName(parent);
    this.#packageNames.set(directory, name);
    return name;
  }

  #record(id: string, usages: readonly VariantsUsage[], read: string | null): void {
    this.#usages.set(id, [...(this.#usages.get(id) ?? []), ...usages]);
    if (read !== null) this.#read.set(id, new Set([...(this.#read.get(id) ?? []), read]));
  }

  #unreadable(id: string, file: string, framework: VariantsUsage["framework"], reason: string, line = 1, column = 1): void {
    this.#record(id, [{ file, line, column, framework, slot: null, variants: null, reason }], null);
  }

  /**
   * Reads one module ahead of the framework plugins, and forgets what an earlier build recorded for it. A script module
   * that names `@iterbar/svelte` is analysed here, one that names `@iterbar/react` when the Babel pass compiles it, and
   * a Svelte component as the Svelte compiler receives it ({@link svelteComponent}). Any other module that imports
   * either package fails closed at the end of the build.
   */
  transform(code: string, id: string, root: SourceRoot, svelte: () => SvelteParser | null): void {
    for (const state of [this.#usages, this.#read, this.#pending]) state.delete(id);
    const file = analysisPath(root, id);
    if (file === null || NOT_CODE_QUERY.test(id) || !(SCRIPT.test(id) || SCRIPT.test(id.split("?")[0]!))) return;
    if (code.includes(REACT_PACKAGE)) this.#pending.set(id, file);
    if (!code.includes(SVELTE_PACKAGE)) return;
    const parser = svelte();
    const found = parser ? svelteScriptVariants(parser, code, id, /\.[cm]?tsx?$/.test(id.split("?")[0]!)) : null;
    if (found) this.#record(id, svelteUsages(found, code, file), SVELTE_PACKAGE);
  }

  /**
   * A Svelte component, module `id`, exactly as `vite-plugin-svelte` hands it to the Svelte compiler: after every
   * preprocessor (the app's and those other Vite plugins add) and every Vite transform before the compiler.
   */
  svelteComponent(code: string, id: string, root: SourceRoot, parser: SvelteParser | null): void {
    const file = analysisPath(root, id);
    this.#usages.delete(id);
    if (file === null || !code.includes(SVELTE_PACKAGE)) return;
    const found = parser ? svelteVariants(parser, code, id.split("?")[0]!) : null;
    if (found) this.#record(id, svelteUsages(found, code, file), SVELTE_PACKAGE);
  }

  /** `api.reactBabel`: adds the analysis to `@vitejs/plugin-react`'s Babel pass of a module that names `@iterbar/react`. */
  reactBabel(babel: BabelOptions, id: string): void {
    const file = this.#pending.get(id);
    if (file === undefined) return;
    const plugin: BabelPlugin = reactVariantsPlugin(file, (usage) => this.#record(id, [usage], null), () => {
      this.#pending.delete(id);
      this.#record(id, [], REACT_PACKAGE);
    });
    babel.plugins.push(plugin);
  }

  /**
   * Why module `id` loads `name` in a way the analysis did not read, or null: through another specifier (an alias), or
   * by name in code no analysis read (a file type the framework compilers do not handle, or a compiler that ran without
   * the analysis).
   */
  async #unread(id: string, name: string, graph: ModuleGraph): Promise<string | null> {
    let named = false;
    for (const source of importSources(graph.astOf(id))) {
      if (source === REACT_PACKAGE || source === SVELTE_PACKAGE) {
        named ||= source === name;
        continue;
      }
      const resolved = await graph.resolve(source, id).catch(() => null);
      if (resolved !== null && this.packageOf(resolved) === name) {
        return `the module imports ${name} under another name (${JSON.stringify(source)}), so its Variants cannot be checked`;
      }
    }
    if (named && this.#read.get(id)?.has(name)) return null;
    return `the module imports ${name}, but ${name === REACT_PACKAGE ? "@vitejs/plugin-react's Babel pass" : "vite-plugin-svelte"} `
      + "did not compile it with the analysis, so its Variants cannot be checked";
  }

  /**
   * The third-party modules of the graph (in a `node_modules` directory, not an Iterbar package) that load an Iterbar
   * package, themselves or through other third-party modules, with the package: a dependency that re-exports
   * `Variants` hides its uses from the analysis, which does not read `node_modules`.
   */
  #thirdPartyLoads(ids: readonly string[], graph: ModuleGraph): Map<string, string> {
    const loads = new Map<string, string>();
    const importers = new Map<string, string[]>();
    const pending: string[] = [];
    for (const id of ids) {
      if (!inNodeModules(id) || this.packageOf(id) !== null) continue;
      for (const imported of graph.importsOf(id)) {
        const name = this.packageOf(imported);
        if (name !== null && !loads.has(id)) {
          loads.set(id, name);
          pending.push(id);
        }
        const known = importers.get(imported);
        if (known) known.push(id);
        else importers.set(imported, [id]);
      }
    }
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      for (const importer of importers.get(id) ?? []) {
        if (loads.has(importer)) continue;
        loads.set(importer, loads.get(id)!);
        pending.push(importer);
      }
    }
    return loads;
  }

  /**
   * The end of one build of an environment. Every project module of its graph that imports either package, from any
   * installation and under any name, must have been read by an analysis through that package's own name, or it fails
   * closed, and so does one that imports a third-party module loading either package. The packages' own modules (in a
   * workspace, outside `node_modules`) are not the project's. `iterbar check`
   * then collects the usages of the graph's modules; a plain build warns about each leftover it did not warn about in
   * its last build.
   */
  async finish(root: SourceRoot, graph: ModuleGraph, warn: (message: string) => void, environment = ""): Promise<void> {
    for (const [id, file] of this.#pending) {
      this.#unreadable(id, file, "react", `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`);
    }
    this.#pending.clear();
    const ids = [...graph.ids];
    const thirdParty = this.#thirdPartyLoads(ids, graph);
    const usages = new Map<string, VariantsUsage>();
    const add = (usage: VariantsUsage) => usages.set(usageKey(usage), merge(usages.get(usageKey(usage)), usage));
    for (const id of ids) {
      const file = analysisPath(root, id);
      if (file === null || this.packageOf(id) !== null) continue;
      for (const usage of this.#usages.get(id) ?? []) add(usage);
      const loaded = new Set(graph.importsOf(id).map((imported) => this.packageOf(imported)).filter((name) => name !== null));
      for (const name of loaded) {
        const reason = await this.#unread(id, name, graph);
        if (reason !== null) add({ file, line: 1, column: 1, framework: name === REACT_PACKAGE ? "react" : "svelte", slot: null, variants: null, reason });
      }
      for (const imported of graph.importsOf(id)) {
        const name = thirdParty.get(imported);
        if (name === undefined) continue;
        const dependency = this.#packageName(dirname(imported.split("?")[0]!.replace(/^\0/, ""))) ?? imported;
        add({ file, line: 1, column: 1, framework: name === REACT_PACKAGE ? "react" : "svelte", slot: null, variants: null,
          reason: `the module imports ${dependency}, which loads ${name}, so its Variants cannot be checked` });
      }
    }
    const collector = activeCollector();
    if (collector) {
      for (const usage of usages.values()) collector.usages.set(usageKey(usage), merge(collector.usages.get(usageKey(usage)), usage));
      return;
    }
    const leftovers = [...usages.values()].filter(isLeftover);
    const warned = this.#warned.get(environment) ?? new Set();
    this.#warned.set(environment, new Set(leftovers.map(usageKey)));
    const fresh = leftovers.filter((usage) => !warned.has(usageKey(usage)));
    if (fresh.length === 0) return;
    const listed = fresh.slice(0, MAX_LISTED).map((usage) => `  ${describeUsage(usage)}`);
    if (fresh.length > MAX_LISTED) listed.push(`  and ${fresh.length - MAX_LISTED} more`);
    warn(`${fresh.length === 1 ? "A Variants slot still has" : `${fresh.length} Variants slots still have`} more than one variant `
      + `(the build renders each slot's default). Choose a winner in the Iterbar bar; \`iterbar check\` fails while any is left:\n${listed.join("\n")}`);
  }
}
