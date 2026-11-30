import { readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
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
  /** Whether the build leaves module `id` external: its code is not in the graph. */
  readonly isExternal: (id: string) => boolean;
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

/** What a dependency loads when its manifests cannot be found or read: unknown, so it fails closed. */
const UNREADABLE = "";

/** The fields of a `package.json` the analysis reads. */
interface Manifest {
  readonly name?: unknown;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly peerDependenciesMeta?: unknown;
}

/** An installed package: its real directory (a pnpm link resolved) and its manifest. */
interface Installed {
  readonly directory: string;
  readonly manifest: Manifest;
}

/** The manifest in `directory`: null when it has none, {@link UNREADABLE} when one exists but cannot be read. */
function readManifest(directory: string): Installed | null | typeof UNREADABLE {
  let text: string;
  try {
    text = readFileSync(join(directory, "package.json"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : UNREADABLE;
  }
  try {
    const manifest: unknown = JSON.parse(text);
    return typeof manifest === "object" && manifest !== null && !Array.isArray(manifest)
      ? { directory: realpathSync(directory), manifest } : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

/**
 * The package `name` that code in `directory` loads, found the way Node looks it up (`node_modules/<name>` in the
 * directory and each ancestor) and read directly, so its `exports` do not apply: null when none is installed,
 * {@link UNREADABLE} when a `node_modules/<name>` there has no manifest that can be read.
 */
function installed(name: string, directory: string): Installed | null | typeof UNREADABLE {
  for (let current = directory; ; current = dirname(current)) {
    const candidate = join(current, "node_modules", name);
    const found = readManifest(candidate);
    if (found !== null) return found;
    if (statSync(candidate, { throwIfNoEntry: false })) return UNREADABLE;
    if (dirname(current) === current) return null;
  }
}

/** The package a module file belongs to, with the name a reason gives it (its manifest's, or its directory's). */
interface Owner {
  readonly name: string;
  readonly installed: Installed;
}

/**
 * The package directory that holds a file inside a `node_modules` directory: the one the segments after the last
 * `node_modules` segment name (`ds`, or `@scope/ds`), with that name. Null for a file in no `node_modules` directory,
 * {@link UNREADABLE} for one whose path names no package directory there.
 */
function nodeModulesPackage(path: string): { readonly directory: string; readonly name: string } | null | typeof UNREADABLE {
  const segments = path.split(/[\\/]/);
  const at = segments.lastIndexOf("node_modules");
  if (at === -1) return null;
  const length = segments[at + 1]?.startsWith("@") ? 2 : 1;
  const parts = segments.slice(at + 1, at + 1 + length);
  if (parts.length < length || parts.includes("")) return UNREADABLE;
  return { directory: segments.slice(0, at + 1 + length).join("/"), name: parts.join("/") };
}

/** The path of module `id` without its query and virtual-module prefix. */
function modulePath(id: string): string {
  return id.split("?")[0]!.replace(/^\0/, "");
}

/** The package a bare specifier names (`ds`, `@scope/ds/button` is `@scope/ds`), or null for any other specifier. */
function specifierPackage(specifier: string): string | null {
  return /^((?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*)(?:\/|$)/.exec(specifier)?.[1] ?? null;
}

/** The names a manifest's dependency field lists. */
function dependencyNames(field: unknown): string[] {
  return typeof field === "object" && field !== null && !Array.isArray(field) ? Object.keys(field) : [];
}

/** The fail-closed usage of a project module that imports `dependency`, which loads `load` (or {@link UNREADABLE}). */
function dependencyUsage(file: string, dependency: string, load: string): VariantsUsage {
  const svelte = load === SVELTE_PACKAGE || (load === UNREADABLE && file.endsWith(".svelte"));
  return {
    file, line: 1, column: 1, framework: svelte ? "svelte" : "react", slot: null, variants: null,
    reason: load === UNREADABLE
      ? `the module imports ${dependency}, whose package.json cannot be read, so its Variants cannot be checked`
      : `the module imports ${dependency}, which loads ${load}, so its Variants cannot be checked`,
  };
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
  /** For one {@link finish}: the package each directory belongs to, per {@link #owner}. */
  readonly #owners = new Map<string, Owner | null | typeof UNREADABLE>();
  /** For one {@link finish}: real package directories whose dependencies, followed to the end, load neither package. */
  readonly #clean = new Set<string>();
  /** Per build environment, the leftover locations its last build warned about. */
  readonly #warned = new Map<string, Set<string>>();

  /** A build that uses the plugin started: `iterbar check` counts it, to know the analysis ran. */
  start(): void {
    const collector = activeCollector();
    if (collector) collector.builds += 1;
  }

  /**
   * The package (`@iterbar/react` or `@iterbar/svelte`) a resolved module id belongs to, from any installation: a file
   * whose package ({@link #owner}) is named so, or an external import left by its name. Null for any other module.
   */
  packageOf(id: string): string | null {
    const bare = PACKAGES.find((name) => id === name || id.startsWith(`${name}/`));
    if (bare !== undefined) return bare;
    const owner = this.#ownerOf(id);
    return owner !== null && owner !== UNREADABLE && PACKAGES.includes(owner.name) ? owner.name : null;
  }

  /** The package module `id` belongs to, per {@link #owner}; null for a module that is not a file (a bare or virtual id). */
  #ownerOf(id: string): Owner | null | typeof UNREADABLE {
    const path = modulePath(id);
    return isAbsolute(path) ? this.#owner(path) : null;
  }

  /**
   * The package a file belongs to, by one rule for every module the analysis classifies: inside a `node_modules`
   * directory, the package directory after the last `node_modules` segment, whose manifest is read directly (a nested
   * `package.json`, such as a `dist/package.json` that only sets the module type, is not the package's); elsewhere the
   * nearest `package.json` with a name. Null outside `node_modules` when no manifest names a package,
   * {@link UNREADABLE} when the owning manifest cannot be found or read.
   */
  #owner(path: string): Owner | null | typeof UNREADABLE {
    const inPackage = nodeModulesPackage(path);
    if (inPackage === null) return this.#namedOwner(dirname(path));
    if (inPackage === UNREADABLE) return UNREADABLE;
    const known = this.#owners.get(inPackage.directory);
    if (known !== undefined) return known;
    const found = readManifest(inPackage.directory);
    const owner = found === null || found === UNREADABLE ? UNREADABLE
      : { name: typeof found.manifest.name === "string" ? found.manifest.name : inPackage.name, installed: found };
    this.#owners.set(inPackage.directory, owner);
    return owner;
  }

  /** The package of a directory outside `node_modules`: its nearest `package.json` with a name, per {@link #owner}. */
  #namedOwner(directory: string): Owner | null | typeof UNREADABLE {
    const known = this.#owners.get(directory);
    if (known !== undefined) return known;
    const found = readManifest(directory);
    const parent = dirname(directory);
    const owner = found === UNREADABLE ? UNREADABLE
      : found !== null && typeof found.manifest.name === "string" ? { name: found.manifest.name, installed: found }
        : parent === directory ? null : this.#namedOwner(parent);
    this.#owners.set(directory, owner);
    return owner;
  }

  /**
   * How a reason names an imported module: a file outside `node_modules` by its path ({@link analysisPath}), since the
   * package it belongs to may be the app's own; any other by the package it belongs to, or its id.
   */
  #label(id: string, root: SourceRoot): string {
    const path = modulePath(id);
    if (isAbsolute(path) && nodeModulesPackage(path) === null) return analysisPath(root, id) ?? id;
    const owner = this.#ownerOf(id);
    if (owner !== null && owner !== UNREADABLE) return owner.name;
    const inPackage = nodeModulesPackage(modulePath(id));
    return inPackage !== null && inPackage !== UNREADABLE ? inPackage.name : id;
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
   * What an installed package loads at runtime, through the dependencies, peer dependencies and optional dependencies
   * of its manifest followed to the end (each resolved from the real directory of the package that lists it): an
   * Iterbar package, {@link UNREADABLE} when a manifest on the way cannot be read or a dependency it requires is not
   * installed, or null. A peer or optional dependency that is not installed loads nothing.
   */
  #packageLoad(start: Installed): string | null {
    const visited = new Set<string>();
    const pending = [start];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      const { directory, manifest } = current;
      if (visited.has(directory) || this.#clean.has(directory)) continue;
      visited.add(directory);
      if (typeof manifest.name === "string" && PACKAGES.includes(manifest.name)) return manifest.name;
      const required = new Set(dependencyNames(manifest.dependencies));
      const names = new Set([...required, ...dependencyNames(manifest.peerDependencies), ...dependencyNames(manifest.optionalDependencies)]);
      for (const name of names) {
        if (PACKAGES.includes(name)) return name;
        const found = installed(name, directory);
        if (found === UNREADABLE || (found === null && required.has(name))) return UNREADABLE;
        if (found !== null) pending.push(found);
      }
    }
    for (const directory of visited) this.#clean.add(directory);
    return null;
  }

  /**
   * What an external import (one the build leaves to the runtime) of module `importer` loads, per
   * {@link #packageLoad}: a bare specifier's package installed where the importer looks it up, or for an external
   * file, the package it belongs to ({@link #owner}) inside `node_modules` and every manifest up to its package
   * elsewhere ({@link #manifestsLoad}). {@link UNREADABLE} for an import that names no installed package (a URL, a
   * relative path, a file in no named package), null for a Node builtin.
   */
  #externalLoad(imported: string, importer: string, root: SourceRoot): string | null {
    if (isBuiltin(imported)) return null;
    const path = imported.split("?")[0]!;
    if (isAbsolute(path)) {
      if (nodeModulesPackage(path) === null) return this.#manifestsLoad(dirname(path));
      const owner = this.#owner(path);
      return owner === null || owner === UNREADABLE ? UNREADABLE : this.#packageLoad(owner.installed);
    }
    const name = specifierPackage(path);
    const from = modulePath(importer);
    const found = name === null ? null : installed(name, isAbsolute(from) ? dirname(from) : root.path);
    return found === null || found === UNREADABLE ? UNREADABLE : this.#packageLoad(found);
  }

  /**
   * What a file outside `node_modules` in `directory` loads, per {@link #packageLoad}: through every `package.json`
   * from its directory up to and including the nearest one with a name (its package, {@link #owner}), each manifest's
   * dependencies resolved from its own directory, since a nameless manifest on the way (a workspace folder's) may list
   * dependencies of its own. A manifest that only sets the module type adds nothing. {@link UNREADABLE} when a manifest
   * on the way cannot be read or none has a name.
   */
  #manifestsLoad(directory: string): string | null {
    for (let current = directory; ; current = dirname(current)) {
      const found = readManifest(current);
      if (found === UNREADABLE) return UNREADABLE;
      if (found !== null) {
        const load = this.#packageLoad(found);
        if (load !== null || typeof found.manifest.name === "string") return load;
      }
      if (dirname(current) === current) return UNREADABLE;
    }
  }

  /** What module `imported`, an import of `importer`, loads when the analysis does not read it: an external one per {@link #externalLoad}, otherwise null. */
  #dependencyLoad(imported: string, importer: string, root: SourceRoot, graph: ModuleGraph): string | null {
    return graph.isExternal(imported) && this.packageOf(imported) === null ? this.#externalLoad(imported, importer, root) : null;
  }

  /**
   * The third-party modules of the graph (in a `node_modules` directory, not an Iterbar package) that load an Iterbar
   * package, themselves, through an external dependency or through other third-party modules, with what they load: a
   * dependency that re-exports `Variants` hides its uses from the analysis, which does not read `node_modules`. A
   * module whose package's manifest cannot be read ({@link #owner}) may be either package, so it loads
   * {@link UNREADABLE}.
   */
  #thirdPartyLoads(ids: readonly string[], root: SourceRoot, graph: ModuleGraph): Map<string, string> {
    const loads = new Map<string, string>();
    const importers = new Map<string, string[]>();
    const pending: string[] = [];
    for (const id of ids) {
      if (graph.isExternal(id) || this.packageOf(id) !== null) continue;
      if (this.#ownerOf(id) === UNREADABLE) {
        loads.set(id, UNREADABLE);
        pending.push(id);
      }
      if (!inNodeModules(id)) continue;
      for (const imported of graph.importsOf(id)) {
        const name = this.packageOf(imported) ?? this.#dependencyLoad(imported, id, root, graph);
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
   * closed, and so does one that imports a third-party module or an external dependency loading either package, or one
   * whose manifests cannot be read. The packages' own modules (in a workspace, outside `node_modules`) are not the
   * project's. `iterbar check`
   * then collects the usages of the graph's modules; a plain build warns about each leftover it did not warn about in
   * its last build.
   */
  async finish(root: SourceRoot, graph: ModuleGraph, warn: (message: string) => void, environment = ""): Promise<void> {
    for (const [id, file] of this.#pending) {
      this.#unreadable(id, file, "react", `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`);
    }
    this.#pending.clear();
    this.#owners.clear();
    this.#clean.clear();
    const ids = [...graph.ids];
    const thirdParty = this.#thirdPartyLoads(ids, root, graph);
    const usages = new Map<string, VariantsUsage>();
    const add = (usage: VariantsUsage) => usages.set(usageKey(usage), merge(usages.get(usageKey(usage)), usage));
    for (const id of ids) {
      const file = analysisPath(root, id);
      if (file === null || graph.isExternal(id) || this.packageOf(id) !== null) continue;
      for (const usage of this.#usages.get(id) ?? []) add(usage);
      const loaded = new Set(graph.importsOf(id).map((imported) => this.packageOf(imported)).filter((name) => name !== null));
      for (const name of loaded) {
        const reason = await this.#unread(id, name, graph);
        if (reason !== null) add({ file, line: 1, column: 1, framework: name === REACT_PACKAGE ? "react" : "svelte", slot: null, variants: null, reason });
      }
      for (const imported of graph.importsOf(id)) {
        const external = this.#dependencyLoad(imported, id, root, graph);
        if (external !== null) add(dependencyUsage(file, this.#label(imported, root), external));
        const bundled = thirdParty.get(imported);
        if (bundled !== undefined) add(dependencyUsage(file, this.#label(imported, root), bundled));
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
