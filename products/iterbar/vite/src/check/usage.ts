import { AsyncLocalStorage } from "node:async_hooks";
import { BuildEnvironment, type Plugin, type ResolvedConfig, type Rollup } from "vite";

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

interface CheckEnvironment {
  readonly name: string;
  /** Calls through the check's app builder, including a call that has yet to reach Rollup. */
  requested: number;
  /** One entry per Rollup invocation, even when the same environment builds several times. */
  readonly analyses: Map<Rollup.NormalizedInputOptions, boolean>;
  completed: number;
}

export interface CheckCollector {
  readonly configs: WeakSet<ResolvedConfig>;
  readonly instrumented: WeakSet<BuildEnvironment>;
  readonly environments: Map<BuildEnvironment, CheckEnvironment>;
  readonly usages: Map<string, VariantsUsage>;
  closed: boolean;
}

/** The check entry point and an app's bundled copy of the plugin share the same async scope. */
const CHECKS = Symbol.for("@iterbar/vite/check-builds");

function checks(): AsyncLocalStorage<CheckCollector> {
  const holder = globalThis as { [CHECKS]?: AsyncLocalStorage<CheckCollector> };
  return (holder[CHECKS] ??= new AsyncLocalStorage<CheckCollector>());
}

interface EnvironmentHook {
  users: number;
  restore(): void;
}

const ENVIRONMENT_HOOK = Symbol.for("@iterbar/vite/check-environment-hook");

/**
 * A plugin can start vite.build() with an entirely different config and without Iterbar. Vite 7 initializes
 * every standard build environment through this method, including those children. Scope the hook to the
 * lifetime of the checks, and leave environments outside their async scopes alone.
 */
export async function inCheck<T>(collector: CheckCollector, build: () => Promise<T>): Promise<T> {
  const prototype = BuildEnvironment.prototype as BuildEnvironment & { [ENVIRONMENT_HOOK]?: EnvironmentHook };
  let hook = prototype[ENVIRONMENT_HOOK];
  if (!hook) {
    const init = prototype.init;
    const trackedInit = function (this: BuildEnvironment) {
      const owner = activeCheck();
      const ready = init.call(this);
      if (!owner) return ready;
      return ready.then(() => trackEnvironment(owner, this));
    };
    prototype.init = trackedInit;
    hook = prototype[ENVIRONMENT_HOOK] = {
      users: 0,
      restore() {
        if (prototype.init === trackedInit) prototype.init = init;
        delete prototype[ENVIRONMENT_HOOK];
      },
    };
  }
  hook.users += 1;
  try {
    return await checks().run(collector, build);
  } finally {
    collector.closed = true;
    hook.users -= 1;
    if (hook.users === 0) hook.restore();
  }
}

export function activeCheck(): CheckCollector | null {
  const collector = checks().getStore();
  return collector && !collector.closed ? collector : null;
}

function checkEnvironment(collector: CheckCollector, environment: BuildEnvironment): CheckEnvironment {
  let record = collector.environments.get(environment);
  if (!record) {
    record = { name: environment.name, requested: 0, analyses: new Map(), completed: 0 };
    collector.environments.set(environment, record);
  }
  return record;
}

export function requestBuild(collector: CheckCollector, environment: BuildEnvironment): void {
  if (activeCheck() === collector) checkEnvironment(collector, environment).requested += 1;
}

/**
 * Also cover Iterbar-enabled builds that use a custom environment factory or load another copy of Vite.
 * Vite calls the factory after all configResolved hooks, even the asynchronous ones.
 */
export function trackCheckBuilds(config: ResolvedConfig): void {
  const collector = activeCheck();
  if (!collector || collector.configs.has(config)) return;
  collector.configs.add(config);

  const create = config.build.createEnvironment;
  config.build.createEnvironment = async (name, resolved) => {
    const environment = await create(name, resolved);
    trackEnvironment(collector, environment);
    return environment;
  };
}

function trackEnvironment(collector: CheckCollector, environment: BuildEnvironment): void {
  if (activeCheck() !== collector || collector.instrumented.has(environment)) return;
  collector.instrumented.add(environment);

  // Keep a tracker even when the config does not load Iterbar or filters it out of this environment.
  const plugins = environment.plugins;
  Object.defineProperty(environment, "plugins", {
    configurable: true,
    get: () => activeCheck() === collector ? [...plugins, trackBuild] : plugins,
  });

  // Vite chooses whether to start a watcher before Rollup calls any plugin hooks. Guard the effective
  // options, including overrides from a custom factory or a buildApp callback.
  const options = environment.config.build;
  let watch = options.watch;
  Object.defineProperty(options, "watch", {
    configurable: true,
    enumerable: true,
    get: () => checks().getStore() === collector ? null : watch,
    set: (value: typeof watch) => { watch = value; },
  });

  // Vite sets isBuilt only after output and closeBundle finish. A detached build can finish analysis
  // and leave other hooks pending when the app builder returns.
  let built = environment.isBuilt;
  Object.defineProperty(environment, "isBuilt", {
    configurable: true,
    enumerable: true,
    get: () => built,
    set: (value: boolean) => {
      built = value;
      if (value && activeCheck() === collector) checkEnvironment(collector, environment).completed += 1;
    },
  });
}

const trackBuild: Plugin = {
  name: "iterbar:check-build",
  buildStart(options) {
    const collector = activeCheck();
    if (collector && this.environment.mode === "build") {
      checkEnvironment(collector, this.environment).analyses.set(options, false);
    }
  },
};

export interface CheckAnalysis {
  readonly collector: CheckCollector;
  complete(): boolean;
}

/** Capture the actual Rollup invocation. Rollup passes the same input options to each buildStart hook. */
export function checkAnalysis(environment: BuildEnvironment, options: Rollup.NormalizedInputOptions): CheckAnalysis | undefined {
  const collector = activeCheck();
  if (!collector) return;
  return {
    collector,
    complete() {
      if (activeCheck() !== collector) return false;
      const analyses = collector.environments.get(environment)?.analyses;
      if (!analyses?.has(options)) return false;
      analyses.set(options, true);
      return true;
    },
  };
}

export function buildCheckError(collector: CheckCollector): string | null {
  if (collector.environments.size === 0) {
    return "the build did not use the Iterbar Vite plugin; add iterbar() from @iterbar/vite to the Vite config's plugins";
  }
  const errors = new Set<string>();
  for (const { name, requested, analyses, completed } of collector.environments.values()) {
    if (completed < Math.max(requested, analyses.size)) {
      errors.add(`the "${name}" environment build did not finish before the check returned`);
    } else if (analyses.size !== completed || [...analyses.values()].some((finished) => !finished)) {
      errors.add(`the "${name}" environment did not use the Iterbar Vite plugin or did not finish its analysis; add iterbar() from @iterbar/vite to that environment's plugins`);
    }
  }
  return errors.size === 0 ? null : [...errors].join(". ");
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
