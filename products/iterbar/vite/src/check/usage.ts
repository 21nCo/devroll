import { AsyncLocalStorage } from "node:async_hooks";
import type { Plugin as VitePlugin } from "vite";

/** One `Variants` element (or other use of `Variants`) the analysis found in a project source file. */
export interface VariantsUsage {
  /** Project-relative path with `/` separators. */
  readonly file: string;
  /** 1-based. */
  readonly line: number;
  /** 1-based. */
  readonly column: number;
  readonly framework: "react" | "svelte";
  /** The slot name when it is written as a literal, otherwise null. */
  readonly slot: string | null;
  /** The variant names when the compiler's AST spells them out, or null when they cannot be read statically. */
  readonly variants: readonly string[] | null;
  /** Why the variants cannot be read statically; null when they can. */
  readonly reason: string | null;
}

/** Whether a usage still has more than one variant; one whose variants cannot be read counts as more (fail closed). */
export function isLeftover(usage: VariantsUsage): boolean {
  return usage.variants === null || usage.variants.length > 1;
}

export function usageKey(usage: Pick<VariantsUsage, "file" | "line" | "column">): string {
  return `${usage.file}:${usage.line}:${usage.column}`;
}

/** One usage of a location: the union of every compiled module's usage there (a file compiled with two queries). */
export function mergeUsage(a: VariantsUsage | undefined, b: VariantsUsage): VariantsUsage {
  if (!a || a.variants === null) return a ?? b;
  if (b.variants === null) return b;
  return { ...a, variants: [...new Set([...a.variants, ...b.variants])] };
}

/** `src/App.tsx:12:5 pricing: v1, v2` or `src/App.tsx:12:5 (slot not a literal): the variants are a function call`. */
export function describeUsage(usage: VariantsUsage): string {
  const where = `${usageKey(usage)} ${usage.slot ?? "(slot not a literal)"}`;
  return usage.variants === null ? `${where}: ${usage.reason ?? "the variants cannot be read statically"}` : `${where}: ${usage.variants.join(", ")}`;
}

/** One file of a build's output, as Rollup's `OutputBundle` or `RollupOutput` lists it, read only by these fields. */
export interface OutputFile {
  readonly type: "chunk" | "asset";
  readonly fileName: string;
  /** A chunk's modules, by module id. */
  readonly modules?: Readonly<Record<string, unknown>>;
  /** A chunk's static and dynamic imports: other chunks' file names and the ids of external modules. */
  readonly imports?: readonly string[];
  readonly dynamicImports?: readonly string[];
  readonly facadeModuleId?: string | null;
  readonly isEntry?: boolean;
  /** A chunk's rendered code. */
  readonly code?: string;
  /** An asset's content. */
  readonly source?: string | Uint8Array;
  /** An asset's source files, when it is a file copied into the output (none for a bundled worker's files). */
  readonly originalFileName?: string | null;
  readonly originalFileNames?: readonly string[];
}

/**
 * What the Iterbar plugin (or the check's worker probe) in one build of a running check reports about it, keyed by
 * the build's Vite environment.
 */
export interface BuildReport {
  /** The build's Vite environment: a check-owned build's is the one the check built. */
  readonly environment: object;
  /** The environment's name, for diagnostics. */
  readonly name: string;
  /** The project root of the build's config. */
  readonly root: string;
  /** Whether it is a worker that a build of the check bundles. */
  readonly worker: boolean;
  /** The modules its runtime provides (Vite's `resolve.builtins`), which load no package. */
  readonly builtins: readonly (string | RegExp)[];
  /** The Iterbar analysis' usages by module id once its analysis finished; null without the analysis (a worker probe). */
  usages: ReadonlyMap<string, readonly VariantsUsage[]> | null;
  /** The build's generated output, every output of it in turn; null until one is generated. */
  output: readonly OutputFile[] | null;
  /** Whether the build has closed (its last hook ran): a build it started must have, before the check accepts it. */
  done: boolean;
}

/**
 * One build the check owns, while it runs. The Iterbar plugin copies of that build, and of each build or worker it
 * starts (SvelteKit's client build, a bundled worker), run in its async scope ({@link inCheckBuild}) and report there.
 * When the build returns, the scope closes: a build that runs later (one a callback started) is not the check's, and
 * warns as any other build.
 */
export interface CheckScope {
  open: boolean;
  /** The check the build belongs to: a build of another check, run from one of this build's hooks, is not refused. */
  readonly check: object;
  readonly reports: BuildReport[];
}

/** The async scope of each running check build, process-wide so every plugin copy (the app's Vite config bundles its own) shares it. */
const CHECKS = Symbol.for("@iterbar/vite/check-scope-v2");

function scopes(): AsyncLocalStorage<CheckScope> {
  const holder = globalThis as { [CHECKS]?: AsyncLocalStorage<CheckScope> };
  return (holder[CHECKS] ??= new AsyncLocalStorage<CheckScope>());
}

/** Runs one check-owned build in its scope, which every build or worker it starts inherits. */
export function inCheckBuild<T>(scope: CheckScope, build: () => Promise<T>): Promise<T> {
  return scopes().run(scope, build);
}

/** The open check scope the current hook runs in, or null for any other build (or a check build that has returned). */
export function checkScope(): CheckScope | null {
  const scope = scopes().getStore();
  return scope?.open === true && Array.isArray(scope.reports) ? scope : null;
}

/** The report of `environment` in `scope`, made on first use. */
export function reportOf(scope: CheckScope, environment: object, describe: () => BuildDescription): BuildReport {
  const known = scope.reports.find((report) => report.environment === environment);
  if (known) return known;
  const report: BuildReport = { environment, ...describe(), usages: null, output: null, done: false };
  scope.reports.push(report);
  return report;
}

/** What a report says about its build before the build reports anything. */
export type BuildDescription = Pick<BuildReport, "name" | "root" | "worker" | "builtins">;

/** How a check's report names a build and its project, by its Vite environment. */
export function describeBuild(environment: {
  readonly name: string;
  readonly config: { readonly root: string; readonly isWorker: boolean; readonly resolve: { readonly builtins: readonly (string | RegExp)[] } };
}): BuildDescription {
  const { root, isWorker, resolve } = environment.config;
  return { name: environment.name, root, worker: isWorker === true, builtins: resolve.builtins };
}

/** Adds one output of a build (a build with several outputs generates each in turn) to its report. */
export function addOutput(report: BuildReport, files: readonly OutputFile[]): void {
  report.output = [...(report.output ?? []), ...files];
}

/**
 * The worker probe: in each worker a check build bundles, it reports the worker's output, so that a worker the Iterbar
 * plugin does not analyse is matched and judged by it too. The check adds it to its own config's worker plugins, and
 * the Iterbar plugin to those of a build that a check build starts, both through Vite's config merge.
 */
export const workerProbe: VitePlugin = {
  name: "iterbar-check-worker",
  buildStart() {
    const scope = checkScope();
    if (scope && this.environment.config.isWorker) reportOf(scope, this.environment, () => describeBuild(this.environment));
  },
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      const scope = checkScope();
      if (!scope || !this.environment.config.isWorker) return;
      const report = reportOf(scope, this.environment, () => describeBuild(this.environment));
      // The Iterbar plugin, when the worker has it too, reports the same output.
      if (report.usages === null) addOutput(report, Object.values(bundle) as OutputFile[]);
    },
  },
};

/** The parts of a resolved Vite config whose `build.watch` makes a build return a watcher before it compiles. */
interface WatchedConfig {
  readonly build: { watch?: unknown };
  readonly environments: Readonly<Record<string, { readonly build: { watch?: unknown } }>>;
}

/**
 * Turns `build.watch` off, top-level and in every environment, for a build that a check build starts with its own
 * config: it inherits neither the check's plugin nor its watch setting, and a watching build would return before it
 * compiles and never end.
 */
export function buildOnce(config: WatchedConfig): void {
  config.build.watch = null;
  for (const environment of Object.values(config.environments)) environment.build.watch = null;
}

/** An AST node as both Babel and ESTree (Svelte's parser) shape it, read only by `type` and named fields. */
export interface Node {
  readonly type: string;
  readonly [field: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** The expression inside TypeScript assertions and parentheses: `({ a } as const)` is `{ a }`. */
export function unwrapExpression(node: Node): Node {
  let current = node;
  while (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ParenthesizedExpression"].includes(current.type)
    && isNode(current.expression)) {
    current = current.expression;
  }
  return current;
}

/** A property key that names itself: `a`, `"a"`, `1`, or a computed string literal (`["a"]`); otherwise null. */
function keyName(property: Node): string | null {
  const key = property.key;
  if (!isNode(key)) return null;
  if (!property.computed && key.type === "Identifier") return String(key.name);
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") return String(key.value);
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return String(key.value);
  if (key.type === "TemplateLiteral" && Array.isArray(key.expressions) && key.expressions.length === 0 && Array.isArray(key.quasis)) {
    const cooked = (key.quasis[0] as { value?: { cooked?: unknown } } | undefined)?.value?.cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

export type StaticVariants = { readonly variants: readonly string[] } | { readonly reason: string };

/** The variant names of an object literal, or why they cannot be read: a spread or a computed key. */
export function objectVariants(node: Node): StaticVariants {
  const names = new Set<string>();
  for (const property of Array.isArray(node.properties) ? node.properties as unknown[] : []) {
    if (!isNode(property)) return { reason: "the variants object has an entry the analysis cannot read" };
    if (property.type === "SpreadElement" || property.type === "SpreadProperty") return { reason: "the variants object spreads another object" };
    const name = keyName(property);
    if (name === null) return { reason: "the variants object has a computed key" };
    names.add(name);
  }
  return { variants: [...names] };
}

/** A description of an expression that is not an object literal, for the report. */
export function dynamicReason(node: Node): string {
  switch (node.type) {
    case "Identifier":
      return `the variants are the variable ${String(node.name)}, which is not a constant object literal used only here`;
    case "CallExpression":
      return "the variants are a function call";
    case "ConditionalExpression":
    case "LogicalExpression":
      return "the variants depend on a condition";
    case "MemberExpression":
    case "OptionalMemberExpression":
      return "the variants are read from another object";
    default:
      return "the variants are not an object literal";
  }
}

/** A string the expression spells out, or null: `"pricing"`, `'pricing'` or `` `pricing` ``. */
export function literalString(node: Node | null | undefined): string | null {
  if (!node) return null;
  const value = unwrapExpression(node);
  if ((value.type === "StringLiteral" || value.type === "Literal") && typeof value.value === "string") return value.value;
  if (value.type === "TemplateLiteral" && Array.isArray(value.expressions) && value.expressions.length === 0) {
    const cooked = (value.quasis as { value?: { cooked?: unknown } }[] | undefined)?.[0]?.value?.cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

/** The index of the last item that `test` accepts, or -1. */
export function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (test(items[index]!)) return index;
  return -1;
}
