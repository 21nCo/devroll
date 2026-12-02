import { AsyncLocalStorage } from "node:async_hooks";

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

/** `src/App.tsx:12:5 pricing: v1, v2` or `src/App.tsx:12:5 (slot not a literal): the variants are a function call`. */
export function describeUsage(usage: VariantsUsage): string {
  const where = `${usageKey(usage)} ${usage.slot ?? "(slot not a literal)"}`;
  return usage.variants === null ? `${where}: ${usage.reason ?? "the variants cannot be read statically"}` : `${where}: ${usage.variants.join(", ")}`;
}

/**
 * Where one `iterbar check` collects the usages of the builds it requested. Only the plugin copies of those builds
 * find it ({@link checkCollectorOf}), and only while the check runs; any other build in the process has none, and
 * warns as usual.
 */
export interface CheckCollector {
  /** How many of the check's builds finished the Iterbar analysis; a build whose plugin never analysed counts for none. */
  builds: number;
  readonly usages: Map<string, VariantsUsage>;
  /** Set when the check returns: a build that ends later (one a callback of the check's build starts) is not the check's. */
  closed: boolean;
}

/** The `api` field of the check's own plugin that holds its {@link CheckCollector}. */
export const CHECK_API = "iterbarCheck";

/** The async scope of each running check, process-wide so every plugin copy (the app's Vite config bundles its own) shares it. */
const CHECKS = Symbol.for("@iterbar/vite/check-scope");

function checks(): AsyncLocalStorage<CheckCollector> {
  const holder = globalThis as { [CHECKS]?: AsyncLocalStorage<CheckCollector> };
  return (holder[CHECKS] ??= new AsyncLocalStorage<CheckCollector>());
}

/** Runs `build` (the check's builds) in the check's scope, which a build that one of its plugins starts inherits. */
export function inCheck<T>(collector: CheckCollector, build: () => Promise<T>): Promise<T> {
  return checks().run(collector, build);
}

function isCollector(value: unknown): value is CheckCollector {
  const candidate = value as Partial<CheckCollector> | null;
  return typeof candidate === "object" && candidate !== null && typeof candidate.builds === "number" && candidate.usages instanceof Map;
}

function isOpen(value: unknown): value is CheckCollector {
  return isCollector(value) && value.closed !== true;
}

/**
 * The collector of the running check that requested the build whose resolved plugins are `plugins`, or null for any
 * other build: the check's own plugin among them carries it in its `api`, and a build that a plugin of the check's
 * build starts with its own config (SvelteKit's client build) runs in the check's scope ({@link inCheck}). A check
 * that has returned is closed, and no build finds it, though a callback it scheduled still runs in its scope.
 */
export function checkCollectorOf(plugins: readonly { readonly api?: unknown }[]): CheckCollector | null {
  for (const plugin of plugins) {
    const collector = (plugin.api as Record<string, unknown> | undefined)?.[CHECK_API];
    if (isCollector(collector)) return isOpen(collector) ? collector : null;
  }
  const scoped = checks().getStore();
  return isOpen(scoped) ? scoped : null;
}

/** The parts of a resolved Vite config whose `build.watch` makes a build return a watcher before it compiles. */
interface WatchedConfig {
  readonly build: { watch?: unknown };
  readonly environments: Readonly<Record<string, { readonly build: { watch?: unknown } }>>;
}

/**
 * Turns `build.watch` off, top-level and in every environment, for a build of a running check: one that a plugin of the
 * check's build starts with its own config inherits neither the check's plugin nor its watch setting, and a watching
 * build would return before it compiles and never end.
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
