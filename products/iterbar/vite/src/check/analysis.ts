import { isAbsolute, relative, sep } from "node:path";
import type { PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import type { SourceRoot } from "../source/location.js";
import { REACT_PACKAGE, reactVariantsPlugin } from "./react.js";
import { SVELTE_PACKAGE, svelteScriptVariants, svelteUsages, svelteVariants, type SvelteParser } from "./svelte.js";
import { activeCollector, describeUsage, isLeftover, usageKey, type VariantsUsage } from "./usage.js";

type BabelPlugin = (babel: { readonly types: typeof BabelTypes }) => PluginObj<PluginPass>;

/** A Babel options object as `@vitejs/plugin-react` passes it to `api.reactBabel`. */
interface BabelOptions {
  plugins: unknown[];
}

/** The module graph as a build's `buildEnd` reads it. */
export interface ModuleGraph {
  readonly ids: Iterable<string>;
  readonly importsOf: (id: string) => readonly string[];
}

/** 1-based line and column of an offset. */
function position(code: string, offset: number): { line: number; column: number } {
  const before = code.slice(0, Math.max(0, offset));
  return { line: before.split("\n").length, column: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

/** How many usages a warning lists before it counts the rest. */
const MAX_LISTED = 10;

const SCRIPT = /\.[cm]?[jt]sx?$/;
/** Modules that are not code, whatever they mention: `?raw`, `?url` and `?inline` imports, data, styles and markup. */
const NOT_CODE_QUERY = /[?&](?:raw|url|inline)(?:[&=]|$)/;
const NOT_CODE = /\.(?:json|css|scss|sass|less|styl|stylus|pcss|postcss|sss|html?|svg|txt)$/i;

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
  readonly #usages = new Map<string, VariantsUsage>();
  readonly #warned = new Set<string>();
  /** React-capable modules that name `@iterbar/react`, by module id, with their path, until the Babel pass reads them. */
  readonly #pending = new Map<string, string>();
  /** Modules whose source names either package, so an import of it there is read by name. */
  readonly #naming = new Set<string>();
  /** What each package resolves to in the build, to find imports of it under another name (an alias). */
  readonly #packages = new Map<string, string>();

  /** A build that uses the plugin started: `iterbar check` counts it, to know the analysis ran. */
  start(): void {
    const collector = activeCollector();
    if (collector) collector.builds += 1;
  }

  /** What `name` (one of the two packages) resolves to in a build. */
  resolved(name: string, id: string | null): void {
    if (id !== null) this.#packages.set(id, name);
  }

  #record(usage: VariantsUsage): void {
    const key = usageKey(usage);
    this.#usages.set(key, usage);
    activeCollector()?.usages.set(key, usage);
  }

  #unreadable(file: string, framework: VariantsUsage["framework"], reason: string, line = 1, column = 1): void {
    this.#record({ file, line, column, framework, slot: null, variants: null, reason });
  }

  /**
   * Reads one module ahead of the framework plugins. A Svelte component, or a script module that names
   * `@iterbar/svelte`, is analysed here; a script module that names `@iterbar/react` waits for the Babel pass. Any other
   * module that names either package and is code fails closed.
   */
  transform(code: string, id: string, root: SourceRoot, svelte: () => SvelteParser | null): void {
    const file = analysisPath(root, id);
    const react = code.includes(REACT_PACKAGE);
    const svelteNamed = code.includes(SVELTE_PACKAGE);
    if (file === null || NOT_CODE_QUERY.test(id)) return;
    const path = id.split("?")[0]!;
    if (react || svelteNamed) this.#naming.add(id);
    if (path.endsWith(".svelte")) {
      const parser = svelte();
      const found = parser ? svelteVariants(parser, code, id) : null;
      if (found) for (const usage of svelteUsages(found, code, file)) this.#record(usage);
      else if (svelteNamed) this.#unreadable(file, "svelte", "the component could not be parsed");
      if (react) this.#unreadable(file, "react", `the component imports ${REACT_PACKAGE}, whose Variants are checked only in React modules`);
      return;
    }
    if (!react && !svelteNamed) return;
    if (!SCRIPT.test(path)) {
      if (!NOT_CODE.test(path)) this.#unreadable(file, react ? "react" : "svelte", "the analysis does not read this type of module, which names Variants' package");
      return;
    }
    if (react) this.#pending.set(id, file);
    if (!svelteNamed) return;
    const parser = svelte();
    const found = parser ? svelteScriptVariants(parser, code, id, /\.[cm]?tsx?$/.test(path)) : null;
    if (found) {
      for (const usage of svelteUsages(found, code, file)) this.#record(usage);
      return;
    }
    const at = position(code, code.indexOf(SVELTE_PACKAGE));
    this.#unreadable(file, "svelte", `the module names ${SVELTE_PACKAGE} but could not be parsed`, at.line, at.column);
  }

  /** `api.reactBabel`: adds the analysis to `@vitejs/plugin-react`'s Babel pass of a module that names `@iterbar/react`. */
  reactBabel(babel: BabelOptions, id: string): void {
    const file = this.#pending.get(id);
    if (file === undefined) return;
    const plugin: BabelPlugin = reactVariantsPlugin(file, (usage) => this.#record(usage), () => this.#pending.delete(id));
    babel.plugins.push(plugin);
  }

  /**
   * The end of one build: a module that names `@iterbar/react` and that the Babel pass never read (no
   * `@vitejs/plugin-react`, or a file type it does not compile) fails closed, and so does a project module that imports
   * either package under another name. A plain build then warns about each slot it has not warned about yet.
   */
  finish(root: SourceRoot, graph: ModuleGraph, warn: (message: string) => void): void {
    for (const [, file] of this.#pending) {
      this.#unreadable(file, "react", `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`);
    }
    this.#pending.clear();
    for (const id of graph.ids) {
      const file = analysisPath(root, id);
      if (file === null || this.#naming.has(id)) continue;
      const aliased = graph.importsOf(id).map((imported) => this.#packages.get(imported)).find((name) => name !== undefined);
      if (aliased === undefined) continue;
      this.#unreadable(file, aliased === REACT_PACKAGE ? "react" : "svelte",
        `the module imports ${aliased} under another name (an alias), so its Variants cannot be checked`);
    }
    if (activeCollector()) return;
    const fresh = [...this.#usages.values()].filter((usage) => isLeftover(usage) && !this.#warned.has(usageKey(usage)));
    if (fresh.length === 0) return;
    for (const usage of fresh) this.#warned.add(usageKey(usage));
    const listed = fresh.slice(0, MAX_LISTED).map((usage) => `  ${describeUsage(usage)}`);
    if (fresh.length > MAX_LISTED) listed.push(`  and ${fresh.length - MAX_LISTED} more`);
    warn(`${fresh.length === 1 ? "A Variants slot still has" : `${fresh.length} Variants slots still have`} more than one variant `
      + `(the build renders each slot's default). Choose a winner in the Iterbar bar; \`iterbar check\` fails while any is left:\n${listed.join("\n")}`);
  }
}
