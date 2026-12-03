import { AsyncLocalStorage } from "node:async_hooks";
import type { BuildEnvironment, Environment, ResolvedConfig, Rollup } from "vite";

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

/** The union of usages at one location, which can be compiled in multiple environments or with different queries. */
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

/**
 * Where one `iterbar check` collects the usages of the builds it requested. Only the plugin copies of those builds
 * contribute to it, and only while the check runs. Other builds warn as usual.
 */
export interface CheckCollector {
  /** How many of the check's builds finished the Iterbar analysis; a build whose plugin never analysed counts for none. */
  builds: number;
  pending: number;
  uncoveredWorker: boolean;
  failure?: { cause: unknown };
  readonly usages: Map<string, VariantsUsage>;
  /** Set when the check returns: a build that ends later (one a callback of the check's build starts) is not the check's. */
  closed: boolean;
}

type GraphKey = Rollup.PluginContext["getModuleInfo"];

interface CheckBuild {
  readonly collector: CheckCollector;
  readonly environment: BuildEnvironment;
  readonly workerConfigs: ReadonlySet<ResolvedConfig>;
  readonly usages: Map<string, VariantsUsage>;
  graph?: GraphKey;
  started: boolean;
  graphEnded?: boolean;
  analysed: boolean;
  ambiguity?: Error;
  closed: boolean;
}

/** Config bundling can load a second copy of the Iterbar plugin. Both copies see the same explicit build request. */
const CHECK_BUILD = Symbol.for("@iterbar/vite/check-build-request");

function checkBuilds(): AsyncLocalStorage<CheckBuild> {
  const holder = globalThis as { [CHECK_BUILD]?: AsyncLocalStorage<CheckBuild> };
  return (holder[CHECK_BUILD] ??= new AsyncLocalStorage<CheckBuild>());
}

/** The check-owned config's worker factory is called when Vite starts its own worker subbuild. */
export function noteUncoveredWorker(collector: CheckCollector, config: ResolvedConfig): void {
  const request = checkBuilds().getStore();
  if (request?.collector === collector && request.workerConfigs.has(config) && !request.graphEnded && !request.closed && !collector.closed) {
    collector.uncoveredWorker = true;
  }
}

export async function runCheckBuild<T>(
  collector: CheckCollector, environment: BuildEnvironment, workerConfigs: ReadonlySet<ResolvedConfig>, build: () => Promise<T>,
): Promise<T> {
  const request: CheckBuild = { collector, environment, workerConfigs, usages: new Map(), started: false, analysed: false, closed: false };
  collector.pending += 1;
  try {
    const result = await checkBuilds().run(request, build);
    if (request.ambiguity) throw request.ambiguity;
    return result;
  } catch (cause) {
    collector.failure ??= { cause };
    throw cause;
  } finally {
    // A later output hook can fail after analysis completed. Keep the diagnostics from an unambiguous graph.
    if (request.analysed && !request.ambiguity && !collector.closed) {
      for (const [key, usage] of request.usages) collector.usages.set(key, mergeUsage(collector.usages.get(key), usage));
      collector.builds += 1;
    }
    request.closed = true;
    collector.pending -= 1;
  }
}

function openRequest(environment: Environment): CheckBuild | undefined {
  const request = checkBuilds().getStore();
  if (request?.environment === environment && !request.closed && !request.collector.closed) return request;
}

function ambiguousGraph(request: CheckBuild): never {
  request.ambiguity ??= new Error(`more than one Rollup graph used the check's "${request.environment.name}" build request`);
  throw request.ambiguity;
}

/** A Rollup invocation can forward the check's wrapped plugins to another invocation. Reject that ambiguity. */
export function startCheckGraph(collector: CheckCollector, environment: Environment): void {
  const request = openRequest(environment);
  if (request?.collector !== collector) return;
  if (request.started) ambiguousGraph(request);
  request.started = true;
}

/** The plugin passed in the check's own config binds the requested environment to its Rollup graph. */
export function registerCheckGraph(collector: CheckCollector, environment: Environment, graph: GraphKey): void {
  const request = openRequest(environment);
  if (request?.collector !== collector) return;
  if (request.graph && request.graph !== graph) ambiguousGraph(request);
  request.graph = graph;
}

/** Worker transforms belong to the input graph. Builds launched from output hooks are outside it. */
export function finishCheckGraph(collector: CheckCollector, environment: Environment, graph: GraphKey): void {
  const request = openRequest(environment);
  if (request?.collector === collector && request.graph === graph) request.graphEnded = true;
}

/** A separate builder can inherit the async context, but cannot publish into this request's graph. */
export function checkAnalysisOf(environment: Environment, graph: GraphKey): ((usages: ReadonlyMap<string, VariantsUsage>) => boolean) | undefined {
  const request = openRequest(environment);
  if (request?.graph !== graph) return;
  return (usages) => {
    if (request.closed || request.collector.closed || request.ambiguity) return false;
    for (const [key, usage] of usages) request.usages.set(key, mergeUsage(request.usages.get(key), usage));
    request.analysed = true;
    return true;
  };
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
