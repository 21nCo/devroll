import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import type { ReactBabelOptions } from "../source/index.js";
import type { ReactParse } from "./babel.js";
import { sourcePath, type SourceRoot } from "../source/location.js";
import { REACT_PACKAGE, reactVariantsPlugin } from "./react.js";
import { SVELTE_PACKAGE, builtScriptVariants, svelteScriptVariants, svelteUsages, svelteVariants, type SvelteParser } from "./svelte.js";
import { describeUsage, isLeftover, literalString, mergeUsage as merge, usageKey, type Node, type VariantsUsage } from "./usage.js";

type BabelPlugin = (babel: { readonly types: typeof BabelTypes }) => PluginObj<PluginPass>;

/** The module graph as a build's `buildEnd` reads it. */
export interface ModuleGraph {
  readonly ids: Iterable<string>;
  /** The ids a module's compiled code imports, statically or dynamically. */
  readonly importsOf: (id: string) => readonly string[];
  /** The parsed compiled code of a module (Rollup's ESTree AST), or null. */
  readonly astOf: (id: string) => unknown;
  /** The code of a module after every transform of the build, or null. */
  readonly codeOf: (id: string) => string | null;
  /** Whether the build leaves module `id` external: its code is not in the graph. */
  readonly isExternal: (id: string) => boolean;
  /** What `source` imported from `importer` resolves to, or null. */
  readonly resolve: (source: string, importer: string) => Promise<string | null>;
  /** The modules the build environment's runtime provides (Vite's `resolve.builtins`), which load no package. */
  readonly builtins: readonly (string | RegExp)[];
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

/** Whether module `id` is a file in a `node_modules` directory. */
function inNodeModules(id: string): boolean {
  return id.split("?")[0]!.split(/[\\/]/).includes("node_modules");
}

/** What a dependency loads when its manifests cannot be found or read: unknown, so it fails closed. */
const UNREADABLE = "";

/** What external code outside `node_modules` loads: unknown, as no manifest says what Node resolves for it, so it fails closed. */
const EXTERNAL_FILE = "\0external-file";
/** What a dependency loads when a package it loads is such code (a linked workspace package): unknown too. */
const EXTERNAL_DEPENDENCY = "\0external-dependency";

/** The fields of a `package.json` the analysis reads. */
interface Manifest {
  readonly name?: unknown;
  readonly main?: unknown;
  readonly exports?: unknown;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly peerDependenciesMeta?: unknown;
}

/** An installed package: its directory as found, its real directory (a pnpm link resolved) and its manifest. */
interface Installed {
  readonly path: string;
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
      ? { path: directory, directory: realpathSync(directory), manifest } : UNREADABLE;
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

/** An installed package, including files it vendors without a manifest of their own (`vendored` names the nested package). */
type PackageTarget = { readonly kind: "package"; readonly name: string; readonly installed: Installed; readonly vendored?: string };

/** A load target by its real path ({@link VariantsAnalysis.#classify}): code outside `node_modules`, a package in it, or unreadable. */
type Target =
  | { readonly kind: "source"; readonly path: string; readonly name: string | null }
  | PackageTarget
  | typeof UNREADABLE;

/** The real path of `path` (links resolved); `path` itself when nothing is there (a virtual module), null on any other error. */
function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? path : null;
  }
}

/** Whether `directory` has a `package.json` entry on disk (such as a dangling symlink) or cannot be inspected. */
function hasManifestEntry(directory: string): boolean {
  try {
    return lstatSync(join(directory, "package.json"), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
}

/**
 * The package holding real path `segments` in the `node_modules` directory at segment `at`: the directory after it (`ds`,
 * `@scope/ds`), or in a generated dot-directory (`.prisma`) the nearest one below it whose `package.json` has a name.
 * A vendored copy with no manifest belongs to the package enclosing its `node_modules` directory.
 */
function packageIn(segments: readonly string[], at: number): PackageTarget | typeof UNREADABLE {
  const first = segments[at + 1] ?? "";
  const length = first.startsWith("@") ? 2 : 1;
  const parts = segments.slice(at + 1, at + 1 + length);
  if (parts.length < length || parts.includes("")) return UNREADABLE;
  if (first.startsWith(".")) {
    for (let below = segments.length; below > at + 1; below -= 1) {
      const found = readManifest(segments.slice(0, below).join("/"));
      if (found === UNREADABLE) return UNREADABLE;
      if (found !== null && typeof found.manifest.name === "string") return { kind: "package", name: found.manifest.name, installed: found };
    }
    return UNREADABLE;
  }
  const rootEnd = at + 1 + length;
  const name = parts.join("/");
  const directory = segments.slice(0, rootEnd).join("/");
  const found = readManifest(directory);
  if (found === UNREADABLE) return UNREADABLE;
  if (found !== null) return { kind: "package", name: typeof found.manifest.name === "string" ? found.manifest.name : name, installed: found };

  const enclosing = segments.slice(0, at);
  const parent = enclosing.lastIndexOf("node_modules");
  if (parent === -1 || PACKAGES.includes(name)) return UNREADABLE;
  try {
    // The vendored directory must exist, by its real path: a virtual module under a missing one belongs to no package.
    if (relative(realpathSync(directory), directory) !== "" || !statSync(directory).isDirectory()) return UNREADABLE;
  } catch {
    return UNREADABLE;
  }
  // A dangling manifest symlink also yields ENOENT when read.
  if (hasManifestEntry(directory)) return UNREADABLE;
  for (let below = segments.length; below > rootEnd; below -= 1) {
    const sub = segments.slice(0, below).join("/");
    const nested = readManifest(sub);
    if (nested === UNREADABLE) return UNREADABLE;
    if (nested === null) {
      if (hasManifestEntry(sub)) return UNREADABLE;
      continue;
    }
    if (typeof nested.manifest.name === "string" && PACKAGES.includes(nested.manifest.name)) return UNREADABLE;
  }
  const owner = packageIn(enclosing, parent);
  return owner === UNREADABLE ? UNREADABLE : { ...owner, vendored: name };
}

/** The path of module `id` without its query and virtual-module prefix. */
function modulePath(id: string): string {
  return id.split("?")[0]!.replace(/^\0/, "");
}

/** The package a bare specifier names (`ds`, `@scope/ds/button` is `@scope/ds`), or null for any other specifier. */
function specifierPackage(specifier: string): string | null {
  return /^((?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*)(?:\/|$)/.exec(specifier)?.[1] ?? null;
}

/** Runtime modules of Cloudflare Workers and Bun, which their Vite integrations leave external. */
const RUNTIME_SCHEME = /^(?:cloudflare|bun):/;

/** Whether external module `id` is one the runtime provides: a Node builtin, a runtime scheme or one of the environment's `builtins`. */
function runtimeBuiltin(id: string, builtins: readonly (string | RegExp)[]): boolean {
  return isBuiltin(id) || RUNTIME_SCHEME.test(id) || builtins.some((builtin) => typeof builtin === "string" ? builtin === id : builtin.test(id));
}

/** The names a manifest's dependency field lists. */
function dependencyNames(field: unknown): string[] {
  return typeof field === "object" && field !== null && !Array.isArray(field) ? Object.keys(field) : [];
}

/** The extensions Node's legacy resolution tries after a path. */
const LEGACY_EXTENSIONS = [".js", ".json", ".node"];

/**
 * The first of `candidates` that is a file (a link to one too), as Node's legacy resolution tries them: null when none
 * is, {@link UNREADABLE} when one cannot be inspected (anything but a missing path).
 */
function firstFile(candidates: readonly string[]): string | null | typeof UNREADABLE {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return UNREADABLE;
    }
  }
  return null;
}

/**
 * The file Node's legacy resolution loads for directory `directory` whose `package.json` has `main`: `main` as
 * written, with `.js`, `.json` or `.node`, then its `index` with one, then the directory's `index` with one (an
 * absolute `main` is itself). Null when none is there: nothing runs from the directory.
 */
function legacyEntry(directory: string, main: unknown): string | null | typeof UNREADABLE {
  const index = (path: string) => LEGACY_EXTENSIONS.map((extension) => join(path, `index${extension}`));
  const path = typeof main === "string" && main !== "" ? resolve(directory, main) : null;
  const candidates = path === null ? [] : [path, ...LEGACY_EXTENSIONS.map((extension) => path + extension), ...index(path)];
  return firstFile([...candidates, ...index(directory)]);
}

/** The legacy file Node loads for `path`, a subpath request of a package without `exports`: the file, with an extension, or the directory's entry. */
function legacySubpath(path: string): string | null | typeof UNREADABLE {
  const file = firstFile([path, ...LEGACY_EXTENSIONS.map((extension) => path + extension)]);
  if (file !== null) return file;
  const found = readManifest(path);
  return found === UNREADABLE ? UNREADABLE : legacyEntry(path, found?.manifest.main);
}

/**
 * The relative targets `exports` maps `subpath` (`.` or `./button`) to, every string under the matched key across
 * conditions and fallback arrays, a `*` pattern's targets expanded for the subpath; none when no key matches.
 * {@link UNREADABLE} when Node rejects the field or the analysis cannot expand the match: keys mixing subpaths and
 * conditions, a target not starting with `./`, or a removed folder mapping (a key ending in `/`).
 */
function exportTargets(exports: unknown, subpath: string): string[] | typeof UNREADABLE {
  const keys = typeof exports === "object" && exports !== null && !Array.isArray(exports) ? Object.keys(exports) : [];
  const subpaths = keys.filter((key) => key.startsWith("."));
  if (subpaths.length > 0 && subpaths.length < keys.length) return UNREADABLE;
  const map = (subpaths.length > 0 ? exports : { ".": exports }) as Record<string, unknown>;
  let key = Object.hasOwn(map, subpath) && !subpath.includes("*") ? subpath : null;
  let matched: string | null = null;
  if (key === null) {
    for (const candidate of Object.keys(map)) {
      const star = candidate.indexOf("*");
      if (star === -1) {
        if (candidate.endsWith("/") && subpath.startsWith(candidate)) return UNREADABLE;
        continue;
      }
      const prefix = candidate.slice(0, star);
      const suffix = candidate.slice(star + 1);
      if (suffix.includes("*") || subpath.length < candidate.length || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
      // Node's pattern order: the longest prefix, then the longest key.
      if (key === null || star > key.indexOf("*") || (star === key.indexOf("*") && candidate.length > key.length)) {
        key = candidate;
        matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      }
    }
  }
  const targets: string[] = [];
  const collect = (target: unknown): boolean => {
    if (typeof target === "string") {
      if (!target.startsWith("./")) return false;
      targets.push(matched === null ? target : target.replaceAll("*", matched));
      return true;
    }
    if (Array.isArray(target)) return target.every(collect);
    if (typeof target === "object" && target !== null) return Object.values(target).every(collect);
    return true;
  };
  return key === null || collect(map[key]) ? targets : UNREADABLE;
}

/**
 * The files Node may load for `subpath` (`.` or `./button`) of installed package `found`, as the runtime selects
 * them: with `exports`, each target {@link exportTargets} gives (`main` unused); without, the legacy entry
 * ({@link legacyEntry}, {@link legacySubpath}). None when nothing is there to run; {@link UNREADABLE} when the
 * selection cannot be made.
 */
function entryFiles(found: Installed, subpath: string): string[] | typeof UNREADABLE {
  const { exports, main } = found.manifest;
  if (exports !== undefined && exports !== null) {
    const targets = exportTargets(exports, subpath);
    return targets === UNREADABLE ? UNREADABLE : targets.map((target) => resolve(found.path, target));
  }
  const file = subpath === "." ? legacyEntry(found.path, main) : legacySubpath(resolve(found.path, subpath));
  return file === UNREADABLE ? UNREADABLE : file === null ? [] : [file];
}

/**
 * The fail-closed usage of a project module that imports `dependency`, which loads `load` (or {@link UNREADABLE},
 * {@link EXTERNAL_FILE}: is such a file, or {@link EXTERNAL_DEPENDENCY}: loads one).
 */
function dependencyUsage(file: string, dependency: string, load: string): VariantsUsage {
  const unknown = load === UNREADABLE || load === EXTERNAL_FILE || load === EXTERNAL_DEPENDENCY;
  const svelte = load === SVELTE_PACKAGE || (unknown && file.endsWith(".svelte"));
  const what = load === UNREADABLE ? "whose package.json cannot be read"
    : load === EXTERNAL_FILE ? "which the build leaves external outside node_modules"
    : load === EXTERNAL_DEPENDENCY ? "which loads a module the build leaves external outside node_modules"
    : `which loads ${load}`;
  return {
    file, line: 1, column: 1, framework: svelte ? "svelte" : "react", slot: null, variants: null,
    reason: `the module imports ${dependency}, ${what}, so its Variants cannot be checked`,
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
  /** React modules left out of the Babel pass, which would not parse them, with why; a runtime import of the package there fails closed. */
  readonly #unparsed = new Map<string, string>();
  /** Script modules read ahead of other transforms that used no Variants then: they are read again as the build left them. */
  readonly #cleanScripts = new Set<string>();
  /** For one {@link finish}: each path's {@link #classify} result. */
  readonly #targets = new Map<string, Target>();
  /** For one {@link finish}: real package directories, each with the subpath selected, whose entries and dependencies, followed to the end, load neither package. */
  readonly #clean = new Set<string>();
  /** Per build environment, the leftover locations its last build warned about. */
  readonly #warned = new Map<string, Set<string>>();

  /**
   * The package (`@iterbar/react` or `@iterbar/svelte`) a resolved module id belongs to, from any installation: a file
   * whose {@link #classify} target is named so, or an external import left by its name. Null for any other module.
   */
  packageOf(id: string): string | null {
    const bare = PACKAGES.find((name) => id === name || id.startsWith(`${name}/`));
    if (bare !== undefined) return bare;
    const target = this.#classifyId(id);
    if (target === null || target === UNREADABLE || (target.kind === "package" && target.vendored)) return null;
    return target.name !== null && PACKAGES.includes(target.name) ? target.name : null;
  }

  /** The {@link #classify} target of module `id`; null for a module that is not a file (a bare or virtual id). */
  #classifyId(id: string): Target | null {
    const path = modulePath(id);
    return isAbsolute(path) ? this.#classify(path) : null;
  }

  /**
   * The one rule for every load target, a file or package directory, by its real path: in no `node_modules` it is
   * `source` (named by its nearest named `package.json` only to recognise the Iterbar workspace packages), inside one a
   * `package` ({@link packageIn}); {@link UNREADABLE} when that cannot be read. Cached for one {@link finish}.
   */
  #classify(path: string): Target {
    const known = this.#targets.get(path);
    if (known !== undefined) return known;
    const real = realPath(path);
    const segments = real?.split(/[\\/]/) ?? [];
    const at = segments.lastIndexOf("node_modules");
    let target: Target = UNREADABLE;
    if (real !== null && at !== -1) target = packageIn(segments, at);
    else if (real !== null) {
      const found = readManifest(real);
      const named = found !== null && found !== UNREADABLE && typeof found.manifest.name === "string" ? found.manifest.name : null;
      const above = named !== null || dirname(real) === real ? null : this.#classify(dirname(real));
      target = { kind: "source", path: real, name: named ?? (above !== null && above !== UNREADABLE ? above.name : null) };
    }
    this.#targets.set(path, target);
    return target;
  }

  /** How a reason names an imported module: code outside `node_modules` by its path ({@link analysisPath}), a package by its name. */
  #label(id: string, root: SourceRoot): string {
    const target = this.#classifyId(id);
    if (target === null) return id;
    if (target !== UNREADABLE) return target.kind === "package" ? target.vendored ?? target.name : analysisPath(root, target.path) ?? id;
    return specifierPackage(modulePath(id).split(/[\\/]node_modules[\\/]/).at(-1) ?? "") ?? id;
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
    for (const state of [this.#usages, this.#read, this.#pending, this.#unparsed, this.#cleanScripts]) state.delete(id);
    const file = analysisPath(root, id);
    if (file === null || NOT_CODE_QUERY.test(id) || !(SCRIPT.test(id) || SCRIPT.test(id.split("?")[0]!))) return;
    if (code.includes(REACT_PACKAGE)) this.#pending.set(id, file);
    if (!code.includes(SVELTE_PACKAGE)) return;
    const parser = svelte();
    const typescript = /\.[cm]?tsx?$/.test(id.split("?")[0]!);
    const found = parser ? svelteScriptVariants(parser, code, id, typescript) : null;
    if (!parser || !found) return;
    this.#record(id, svelteUsages(found, code, file), SVELTE_PACKAGE);
    // What was read here covers only this code: its final code is read again at the end of the build ({@link #unread}).
    if (found.length === 0) this.#cleanScripts.add(id);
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

  /**
   * `api.reactBabel`: adds the analysis to `@vitejs/plugin-react`'s Babel pass of a module that names `@iterbar/react`.
   * `code` is the code the plugin compiles, after every transform before it (`reactCompiles` in `babel.ts`). The pass, which
   * the plugin skips in a build without Babel plugins, would throw on code its parser does not accept (decorators,
   * which esbuild compiles), so a module whose code does not parse, or cannot be read, is left out: the build goes on
   * as without the analysis, and the module fails closed where it imports the package at runtime ({@link #unread}).
   * Whether the analysis joined the pass; a later hook can still change the options, so a joined pass that fails is
   * reported to {@link reactFailed}.
   */
  reactBabel(babel: ReactBabelOptions, id: string, code: string | null, parse: ReactParse | null): boolean {
    const file = this.#pending.get(id);
    if (file === undefined) return false;
    const unparsed = code === null ? "the analysis cannot read the code @vitejs/plugin-react compiles"
      : parse === null ? "the analysis cannot load @vitejs/plugin-react's Babel"
        : parse(code, id, babel) ? null : "@vitejs/plugin-react's Babel pass cannot parse it";
    if (unparsed !== null) {
      this.#pending.delete(id);
      this.#unparsed.set(id, unparsed);
      return false;
    }
    const plugin: BabelPlugin = reactVariantsPlugin(file, (usage) => this.#record(id, [usage], null), () => {
      this.#pending.delete(id);
      this.#record(id, [], REACT_PACKAGE);
    });
    // The module gets its own array: @vitejs/plugin-react shares the app's `babel.plugins` between modules.
    babel.plugins = [...babel.plugins, plugin];
    return true;
  }

  /**
   * The Babel pass of module `id` that the analysis joined failed, with the options every `api.reactBabel` hook left
   * (one after Iterbar's can add or remove parser plugins). The module is left out, with what it read forgotten, so the
   * pass runs again without the analysis, and the module fails closed where it imports the package ({@link #unread}).
   */
  reactFailed(id: string): void {
    for (const state of [this.#usages, this.#read, this.#pending]) state.delete(id);
    this.#unparsed.set(id, "@vitejs/plugin-react's Babel pass fails on it");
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
    // A script module read with no use of Variants is read again as the build left it: a use a later transform made fails closed.
    if (named && name === SVELTE_PACKAGE && this.#cleanScripts.has(id)) {
      const code = graph.codeOf(id);
      if (code === null || builtScriptVariants(graph.astOf(id), code)?.length !== 0) {
        return `the module imports ${name}, but a transform after the analysis uses Variants in code the analysis did not read, so its Variants cannot be checked`;
      }
    }
    if (named && this.#read.get(id)?.has(name)) return null;
    const unparsed = name === REACT_PACKAGE ? this.#unparsed.get(id) : undefined;
    if (unparsed !== undefined) return `the module imports ${name}, but ${unparsed}, so its Variants cannot be checked`;
    return `the module imports ${name}, but ${name === REACT_PACKAGE ? "@vitejs/plugin-react's Babel pass" : "vite-plugin-svelte"} `
      + "did not compile it with the analysis, so its Variants cannot be checked";
  }

  /**
   * What an installed package loads at runtime, through the dependencies, peer dependencies and optional dependencies
   * of its manifest followed to the end (each resolved from the real directory of the package that lists it): an
   * Iterbar package, {@link UNREADABLE} when a manifest on the way cannot be read or a dependency it requires is not
   * installed, or null. A peer or optional dependency that is not installed loads nothing. Each package on the way is
   * judged by the real path of its directory and of every file the runtime selects for it ({@link entryFiles}): the
   * `subpath` imported of `start` (null when the file it loads was already judged), the root of a dependency. One that
   * is outside `node_modules` ({@link #classify}): `start` loads {@link EXTERNAL_FILE}, a dependency
   * {@link EXTERNAL_DEPENDENCY}. A selected file in another package follows that package too; a selection that cannot
   * be made is {@link UNREADABLE}.
   */
  #packageLoad(start: Installed, subpath: string | null): string | null {
    const visited = new Set<string>();
    const pending: { readonly found: Installed; readonly subpath: string | null }[] = [{ found: start, subpath }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { found: current } = next;
      const { directory, manifest } = current;
      const key = `${directory}\0${next.subpath ?? ""}`;
      if (visited.has(key) || this.#clean.has(key)) continue;
      visited.add(key);
      if (typeof manifest.name === "string" && PACKAGES.includes(manifest.name)) return manifest.name;
      const entries = next.subpath === null ? [] : entryFiles(current, next.subpath);
      if (entries === UNREADABLE) return UNREADABLE;
      for (const path of [directory, ...entries]) {
        const target = this.#classify(path);
        if (target === UNREADABLE) return UNREADABLE;
        if (target.kind === "source") return current === start ? EXTERNAL_FILE : EXTERNAL_DEPENDENCY;
        // Runtime entries are outside the build graph. The enclosing manifest cannot describe their imports.
        if (target.vendored) return UNREADABLE;
        if (target.installed.directory !== directory) pending.push({ found: target.installed, subpath: null });
      }
      const required = new Set(dependencyNames(manifest.dependencies));
      const names = new Set([...required, ...dependencyNames(manifest.peerDependencies), ...dependencyNames(manifest.optionalDependencies)]);
      for (const name of names) {
        if (PACKAGES.includes(name)) return name;
        const found = installed(name, directory);
        if (found === UNREADABLE || (found === null && required.has(name))) return UNREADABLE;
        if (found !== null) pending.push({ found, subpath: "." });
      }
    }
    for (const key of visited) this.#clean.add(key);
    return null;
  }

  /**
   * What an external import (one the build leaves to the runtime) of module `importer` loads, per
   * {@link #packageLoad}: a bare specifier's package installed where the importer looks it up, or the package an
   * external file belongs to ({@link #classify}). {@link EXTERNAL_FILE} for code outside `node_modules`;
   * {@link UNREADABLE} for an import that names no installed package (a URL, a relative path).
   */
  #externalLoad(imported: string, importer: string, root: SourceRoot): string | null {
    const path = imported.split("?")[0]!;
    if (isAbsolute(path)) {
      const target = this.#classify(path);
      if (target === UNREADABLE) return UNREADABLE;
      if (target.kind === "source") return EXTERNAL_FILE;
      return target.vendored ? UNREADABLE : this.#packageLoad(target.installed, null);
    }
    const name = specifierPackage(path);
    const from = modulePath(importer);
    const found = name === null ? null : installed(name, isAbsolute(from) ? dirname(from) : root.path);
    return found === null || found === UNREADABLE ? UNREADABLE : this.#packageLoad(found, `.${path.slice((name ?? "").length)}`);
  }

  /** What module `imported`, an import of `importer`, loads when the analysis does not read it: an external one per {@link #externalLoad}, otherwise (or a runtime builtin) null. */
  #dependencyLoad(imported: string, importer: string, root: SourceRoot, graph: ModuleGraph): string | null {
    return graph.isExternal(imported) && this.packageOf(imported) === null && !runtimeBuiltin(imported, graph.builtins)
      ? this.#externalLoad(imported, importer, root) : null;
  }

  /**
   * The third-party modules of the graph (in a `node_modules` directory, not an Iterbar package) that load an Iterbar
   * package, themselves, through an external dependency or through other third-party modules, with what they load: a
   * dependency that re-exports `Variants` hides its uses from the analysis, which does not read `node_modules`. A
   * module whose package's manifest cannot be read ({@link #classify}) may be either package, so it loads
   * {@link UNREADABLE}; one that imports an external file outside `node_modules` loads {@link EXTERNAL_DEPENDENCY}.
   */
  #thirdPartyLoads(ids: readonly string[], root: SourceRoot, graph: ModuleGraph): Map<string, string> {
    const loads = new Map<string, string>();
    const importers = new Map<string, string[]>();
    const pending: string[] = [];
    for (const id of ids) {
      if (graph.isExternal(id) || this.packageOf(id) !== null) continue;
      if (this.#classifyId(id) === UNREADABLE) {
        loads.set(id, UNREADABLE);
        pending.push(id);
      }
      if (!inNodeModules(id)) continue;
      for (const imported of graph.importsOf(id)) {
        const name = this.packageOf(imported) ?? this.#dependencyLoad(imported, id, root, graph);
        if (name !== null && !loads.has(id)) {
          loads.set(id, name === EXTERNAL_FILE ? EXTERNAL_DEPENDENCY : name);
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

  /** The end of a build that failed before its graph was complete: it forgets the modules still waiting for Babel. */
  abort(): void {
    this.#pending.clear();
    this.#targets.clear();
    this.#clean.clear();
  }

  /**
   * The end of one build of an environment. Every project module of its graph that imports either package, from any
   * installation and under any name, must have been read by an analysis through that package's own name, or it fails
   * closed, and so does one that imports a third-party module or an external dependency loading either package, or one
   * whose manifests cannot be read. The packages' own modules (in a workspace, outside `node_modules`) are not the
   * project's. It returns the usages by the id of the module they are in, for `iterbar check`. With `warn` (any build that is not the check's), it warns about each leftover it did
   * not warn about in the environment's last build.
   */
  async finish(root: SourceRoot, graph: ModuleGraph, warn: ((message: string) => void) | null, environment = ""): Promise<Map<string, VariantsUsage[]>> {
    for (const [id, file] of this.#pending) {
      this.#unreadable(id, file, "react", `the module imports ${REACT_PACKAGE} but @vitejs/plugin-react's Babel pass did not compile it, so its Variants cannot be checked`);
    }
    this.#pending.clear();
    this.#targets.clear();
    this.#clean.clear();
    const ids = [...graph.ids];
    const thirdParty = this.#thirdPartyLoads(ids, root, graph);
    const usages = new Map<string, VariantsUsage>();
    const byModule = new Map<string, VariantsUsage[]>();
    let id = "";
    const add = (usage: VariantsUsage) => {
      usages.set(usageKey(usage), merge(usages.get(usageKey(usage)), usage));
      byModule.set(id, [...(byModule.get(id) ?? []), usage]);
    };
    for (id of ids) {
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
    if (warn === null) return byModule;
    const leftovers = [...usages.values()].filter(isLeftover);
    const warned = this.#warned.get(environment) ?? new Set();
    this.#warned.set(environment, new Set(leftovers.map(usageKey)));
    const fresh = leftovers.filter((usage) => !warned.has(usageKey(usage)));
    if (fresh.length === 0) return byModule;
    const listed = fresh.slice(0, MAX_LISTED).map((usage) => `  ${describeUsage(usage)}`);
    if (fresh.length > MAX_LISTED) listed.push(`  and ${fresh.length - MAX_LISTED} more`);
    warn(`${fresh.length === 1 ? "A Variants slot still has" : `${fresh.length} Variants slots still have`} more than one variant `
      + `(the build renders each slot's default). Choose a winner in the Iterbar bar; \`iterbar check\` fails while any is left:\n${listed.join("\n")}`);
    return byModule;
  }

  /**
   * Why an external import of a build's output, left to the runtime, may load an Iterbar package, or null when it
   * cannot: for a build the analysis did not read, where only its output can show that it has no Variants.
   */
  outputLoad(imported: string, importer: string, root: SourceRoot, builtins: readonly (string | RegExp)[]): string | null {
    this.#targets.clear();
    this.#clean.clear();
    const name = this.packageOf(imported);
    if (name !== null) return `it imports ${name}`;
    if (runtimeBuiltin(imported, builtins)) return null;
    const load = this.#externalLoad(imported, importer, root);
    if (load === null) return null;
    if (load === UNREADABLE) return `it imports ${this.#label(imported, root)}, which the check cannot read`;
    if (load === EXTERNAL_FILE || load === EXTERNAL_DEPENDENCY) return `it imports ${this.#label(imported, root)}, which loads code outside node_modules`;
    return `it imports ${this.#label(imported, root)}, which loads ${load}`;
  }
}
