import { isAbsolute, relative, sep } from "node:path";
import type { PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import type { SourceRoot } from "../source/location.js";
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

/** One usage of a location: the union of every compiled module's usage there (a file compiled with two queries). */
function merge(a: VariantsUsage | undefined, b: VariantsUsage): VariantsUsage {
  if (!a || a.variants === null) return a ?? b;
  if (b.variants === null) return b;
  return { ...a, variants: [...new Set([...a.variants, ...b.variants])] };
}

/** `path` relative to `from` with `/` separators, or null when it is outside it. */
function inside(from: string, path: string): string | null {
  const rel = relative(from, path);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return null;
  return rel.split(sep).join("/");
}

/**
 * The path a module is reported under: relative to the project root, `../`-relative when the build compiles it from
 * outside the root (a sibling workspace package), or the id itself for a virtual module. Its query is dropped. Null for
 * a third-party module in a `node_modules` directory, which the analysis does not read.
 */
export function analysisPath(root: SourceRoot, id: string): string | null {
  const path = id.split("?")[0]!;
  if (path.split(/[\\/]/).includes("node_modules")) return null;
  if (!isAbsolute(path) || path.includes("\0")) return path.replaceAll("\0", "");
  return inside(root.real, path) ?? inside(root.path, path) ?? relative(root.path, path).split(sep).join("/");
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
  /** What each package resolves to in the build, to find imports of it under another name (an alias). */
  readonly #packages = new Map<string, string>();
  /** Per build environment, the leftover locations its last build warned about. */
  readonly #warned = new Map<string, Set<string>>();

  /** A build that uses the plugin started: `iterbar check` counts it, to know the analysis ran. */
  start(): void {
    const collector = activeCollector();
    if (collector) collector.builds += 1;
  }

  /** What `name` (one of the two packages) resolves to in a build. */
  resolved(name: string, id: string | null): void {
    if (id !== null) this.#packages.set(id, name);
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
   * a Svelte component once its preprocessors have run ({@link svelteMarkup}). Any other module that imports either
   * package fails closed at the end of the build.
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
   * A Svelte component's markup as its last preprocessor leaves it, which is what the Svelte compiler reads
   * (`vite-plugin-svelte` runs the plugin's preprocessor after the app's own).
   */
  svelteMarkup(code: string, filename: string, root: SourceRoot, parser: SvelteParser | null): void {
    const file = analysisPath(root, filename);
    if (file === null || !code.includes(SVELTE_PACKAGE)) return;
    const found = parser ? svelteVariants(parser, code, filename) : null;
    this.#usages.delete(filename);
    if (found) this.#record(filename, svelteUsages(found, code, file), SVELTE_PACKAGE);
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
      if (this.#packages.get(await graph.resolve(source, id).catch(() => null) ?? "") === name) {
        return `the module imports ${name} under another name (${JSON.stringify(source)}), so its Variants cannot be checked`;
      }
    }
    if (named && this.#read.get(id)?.has(name)) return null;
    return `the module imports ${name}, but ${name === REACT_PACKAGE ? "@vitejs/plugin-react's Babel pass" : "vite-plugin-svelte"} `
      + "did not compile it with the analysis, so its Variants cannot be checked";
  }

  /**
   * The end of one build of an environment. Every project module of its graph that imports either package must have
   * been read by an analysis through that package's own name, or it fails closed. `iterbar check` then collects the
   * usages of the graph's modules; a plain build warns about each leftover it did not warn about in its last build.
   */
  async finish(root: SourceRoot, graph: ModuleGraph, warn: (message: string) => void, environment = ""): Promise<void> {
    for (const [id, file] of this.#pending) {
      this.#unreadable(id, file, "react", `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`);
    }
    this.#pending.clear();
    const usages = new Map<string, VariantsUsage>();
    const add = (usage: VariantsUsage) => usages.set(usageKey(usage), merge(usages.get(usageKey(usage)), usage));
    for (const id of graph.ids) {
      const file = analysisPath(root, id);
      if (file === null) continue;
      for (const usage of this.#usages.get(id) ?? []) add(usage);
      const loaded = new Set(graph.importsOf(id).map((imported) => this.#packages.get(imported)).filter((name) => name !== undefined));
      for (const name of loaded) {
        const reason = await this.#unread(id, name, graph);
        if (reason !== null) add({ file, line: 1, column: 1, framework: name === REACT_PACKAGE ? "react" : "svelte", slot: null, variants: null, reason });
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
