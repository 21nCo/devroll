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
  readonly worker: boolean;
  /** Calls through the check's app builder, including a call that has yet to reach Rollup. */
  requested: number;
  started: number;
  /** One entry per Rollup invocation, even when the same environment builds several times. */
  readonly analyses: Map<BuildGraphKey, boolean>;
  completed: number;
}

/** Rollup shares this graph accessor across the plugin contexts of one invocation. */
export type BuildGraphKey = Rollup.PluginContext["getModuleInfo"];

export interface CheckCollector {
  readonly configs: WeakSet<ResolvedConfig>;
  readonly instrumented: WeakSet<BuildEnvironment>;
  readonly initializing: Set<BuildEnvironment>;
  readonly guardedOptions: WeakSet<BuildEnvironment["config"]["build"]>;
  readonly environments: Map<BuildEnvironment, CheckEnvironment>;
  readonly usages: Map<string, VariantsUsage>;
  readonly graphs: WeakMap<BuildGraphKey, CheckEnvironment>;
  readonly compilerGraph: AsyncLocalStorage<BuildGraphKey>;
  readonly graphHasNoVariants: (context: Rollup.PluginContext, environment: BuildEnvironment) => boolean;
  usedIterbar: boolean;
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
      if (!owner || owner.instrumented.has(this)) return init.call(this);
      trackEnvironment(owner, this);
      return initializeEnvironment(owner, this, init);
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

/** A detached child keeps its analysis state after the scope stops accepting results. */
function checkScope(): CheckCollector | undefined {
  return checks().getStore();
}

export function activeCheck(): CheckCollector | null {
  const collector = checkScope();
  return collector && !collector.closed ? collector : null;
}

/** A completed check stops accepting findings, but its in-flight builds still need their own compiler state. */
export function buildGraphKey(context?: Rollup.PluginContext): BuildGraphKey | undefined {
  const collector = checkScope();
  const key = context?.getModuleInfo ?? collector?.compilerGraph.getStore();
  return key && collector?.graphs.has(key) ? key : undefined;
}

function checkEnvironment(collector: CheckCollector, environment: BuildEnvironment): CheckEnvironment {
  let record = collector.environments.get(environment);
  if (!record) {
    record = {
      name: environment.name,
      worker: environment.getTopLevelConfig().isWorker,
      requested: 0,
      started: 0,
      analyses: new Map(),
      completed: 0,
    };
    collector.environments.set(environment, record);
  }
  return record;
}

export function requestBuild(collector: CheckCollector, environment: BuildEnvironment): void {
  if (activeCheck() !== collector) return;
  checkEnvironment(collector, environment).requested += 1;
  trackEnvironment(collector, environment);
  const build = guardWatch(collector, environment.config.build);
  if (build.watch) throw new Error(`build.watch is enabled for the "${environment.name}" environment; iterbar check builds once`);
}

/**
 * Also cover Iterbar-enabled builds that use a custom environment factory or load another copy of Vite.
 * Vite calls the factory after all configResolved hooks, even the asynchronous ones.
 */
export function trackCheckBuilds(config: ResolvedConfig): void {
  const collector = activeCheck();
  if (!collector || config.isWorker || collector.configs.has(config)) return;
  collector.configs.add(config);
  // Custom environments can seal a plugin list copied from the resolved config.
  Object.assign(config, { plugins: [trackBuild, ...config.plugins] });

  const build = config.build;
  const wrap = (create: typeof build.createEnvironment): typeof create => async function (this: typeof build, name, resolved) {
    const environment = await create.call(this, name, resolved);
    trackEnvironment(collector, environment);
    return environment;
  };
  let factory = wrap(build.createEnvironment);
  // Later configResolved hooks can replace or decorate the factory before Vite calls it.
  Object.defineProperty(build, "createEnvironment", {
    configurable: true,
    enumerable: true,
    get: () => factory,
    set: (value: typeof factory) => { factory = wrap(value); },
  });
}

type BuildOptions = BuildEnvironment["config"]["build"];

interface DetachedWatch {
  readonly collector: CheckCollector;
  options?: BuildOptions;
  releaseScheduled?: boolean;
}

const detachedWatches = new WeakMap<BuildEnvironment, DetachedWatch>();

function guardWatch(collector: CheckCollector, options: BuildOptions, environment?: BuildEnvironment): BuildOptions {
  const detached = environment ? detachedWatches.get(environment) : undefined;
  const ownsWatch = detached
    ? () => checkScope() === collector && detached.options === options
    : () => activeCheck() === collector;
  if (detached) {
    if (checkScope() !== collector || detached.options === options) return options;
  } else if (!ownsWatch() || collector.guardedOptions.has(options)) {
    return options;
  }

  let watch = options.watch;
  Object.defineProperty(options, "watch", {
    configurable: true,
    enumerable: true,
    get() {
      if (!ownsWatch()) return watch;
      if (environment && detached && !detached.releaseScheduled) {
        detached.releaseScheduled = true;
        // Vite reads watch and selects its build path synchronously. Release even if it
        // rejects the input or output options before invoking any Rollup hooks.
        queueMicrotask(() => {
          detached.options = undefined;
          if (detachedWatches.get(environment) === detached) detachedWatches.delete(environment);
        });
      }
      return null;
    },
    set: (value: typeof watch) => { watch = value; },
  });
  if (detached) detached.options = options;
  else collector.guardedOptions.add(options);
  return options;
}

function trackEnvironment(collector: CheckCollector, environment: BuildEnvironment): void {
  if (activeCheck() !== collector || collector.instrumented.has(environment)) return;
  collector.instrumented.add(environment);

  const original = Object.getOwnPropertyDescriptor(environment, "plugins");
  if (original?.configurable === false) {
    // Leave the sealed property intact. A factory can use the tracker from the resolved config
    // or provide its own mutable list. Watch is read from the current build settings either way.
    const plugins = environment.plugins;
    if (!plugins.some(isBuildTracker)) {
      if (!Object.isExtensible(plugins)) throw new Error(`cannot track the "${environment.name}" environment's immutable plugin list`);
      (plugins as Plugin[]).unshift(trackBuild);
    }
    const config = environment.config;
    let build = config.build;
    Object.defineProperty(config, "build", {
      configurable: true,
      enumerable: true,
      get: () => guardWatch(collector, build, environment),
      set: (value: typeof build) => { build = value; },
    });
  } else {
    // Vite reads the current plugin list during build input setup, before choosing watch mode.
    const prototype = Object.getPrototypeOf(environment) as object;
    const readPlugins = original?.get ?? (original ? () => original.value : () => Reflect.get(prototype, "plugins", environment));
    const writePlugins = original?.set ?? (original?.writable ? (value: BuildEnvironment["plugins"]) => { original.value = value; } : undefined);
    Object.defineProperty(environment, "plugins", {
      configurable: true,
      enumerable: original?.enumerable ?? false,
      set: writePlugins,
      get() {
        const plugins = readPlugins.call(environment) as BuildEnvironment["plugins"];
        const detached = detachedWatches.get(environment);
        if (activeCheck() !== collector && (!detached || checkScope() !== collector)) return plugins;
        guardWatch(collector, environment.config.build, environment);
        if (collector.closed) return plugins;
        const userPlugins = plugins.filter((plugin) => !isBuildTracker(plugin));
        // Vite sets isBuilt on app environments. Its internal worker bundles use the last closeBundle hook.
        return environment.getTopLevelConfig().isWorker ? [...userPlugins, trackBuild] : [trackBuild, ...userPlugins];
      },
    });
  }

  if (environment.getTopLevelConfig().isWorker) return;

  const initialize = environment.init;
  environment.init = function () {
    return initializeEnvironment(collector, this, initialize);
  };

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

async function initializeEnvironment(collector: CheckCollector, environment: BuildEnvironment, initialize: BuildEnvironment["init"]): Promise<void> {
  if (activeCheck() !== collector) return initialize.call(environment);
  collector.initializing.add(environment);
  await initialize.call(environment);
  if (activeCheck() === collector) {
    collector.initializing.delete(environment);
  } else {
    // Suppress watch only until the resumed child crosses Vite's watch decision.
    detachedWatches.set(environment, { collector });
  }
}

/** The framework APIs called inside these transforms do not receive the Rollup context. */
function scopeCompilerTransforms(option: Rollup.InputPluginOption, collector: CheckCollector): Rollup.InputPluginOption {
  if (!option) return option;
  if (Array.isArray(option)) return option.map((plugin) => scopeCompilerTransforms(plugin, collector));
  if ("then" in option) return option.then((plugins) => scopeCompilerTransforms(plugins, collector));
  const transform = option.transform;
  if (!transform || (option.name !== "vite:react-babel" && option.name !== "vite-plugin-svelte:compile")) return option;
  const original = typeof transform === "function" ? transform : transform.handler;
  const handler: typeof original = function (...args) {
    return collector.compilerGraph.run(this.getModuleInfo, () => original.apply(this, args));
  };
  return { ...option, transform: typeof transform === "function" ? handler : { ...transform, handler } };
}

function isBuildTracker(plugin: Plugin): boolean {
  return plugin.name === trackBuild.name;
}

const trackBuild: Plugin = {
  name: "iterbar:check-build",
  options: {
    order: "pre",
    handler(options) {
      const environment = this.environment;
      if (environment.mode !== "build") return;
      const collector = activeCheck();
      if (!collector) return;
      checkEnvironment(collector, environment).started += 1;
      // Earlier Rollup options hooks can extend the resolved list with nested or conditional plugins.
      return { ...options, plugins: scopeCompilerTransforms(options.plugins, collector) };
    },
  },
  buildStart() {
    const collector = activeCheck();
    const environment = this.environment;
    if (!collector || environment.mode !== "build") return;
    const record = checkEnvironment(collector, environment);
    record.analyses.set(this.getModuleInfo, false);
    collector.graphs.set(this.getModuleInfo, record);
  },
  buildEnd(error) {
    const collector = activeCheck();
    const environment = this.environment;
    if (error || !collector || environment.mode !== "build") return;
    const record = collector.graphs.get(this.getModuleInfo);
    if (!record || record.requested > 0 || environment.getTopLevelConfig().plugins.some((plugin) => plugin.name === "iterbar")) return;

    // Some frameworks start generated builds with a private config, such as SvelteKit's service
    // worker. Prove their graph has no Iterbar usages without claiming any uncompiled usage is safe.
    if (collector.graphHasNoVariants(this, environment)) record.analyses.set(this.getModuleInfo, true);
  },
  closeBundle: {
    order: "post",
    sequential: true,
    handler() {
      const collector = activeCheck();
      const environment = this.environment;
      // Vite awaits its internal web-worker bundle, but does not set isBuilt on it.
      if (collector && environment.mode === "build" && environment.getTopLevelConfig().isWorker) {
        checkEnvironment(collector, environment).completed += 1;
      }
    },
  },
};

export interface CheckAnalysis {
  readonly collector: CheckCollector;
  complete(): boolean;
}

/** Capture ownership before asynchronous analysis, then recheck it when publishing. */
export function checkAnalysis(context: Rollup.PluginContext): CheckAnalysis | undefined {
  const collector = activeCheck();
  const graph = context.getModuleInfo;
  const record = collector?.graphs.get(graph);
  if (!collector || !record) return;
  return {
    collector,
    complete() {
      if (activeCheck() !== collector) return false;
      record.analyses.set(graph, true);
      collector.usedIterbar = true;
      return true;
    },
  };
}

export function buildCheckError(collector: CheckCollector): string | null {
  const errors = new Set<string>();
  for (const environment of collector.initializing) {
    errors.add(`a child build's "${environment.name}" environment did not finish initialization before the check returned`);
  }
  for (const { name, worker, requested, started, analyses, completed } of collector.environments.values()) {
    const owner = worker ? "the web worker's" : requested > 0 ? "the app's" : "a child build's";
    const environment = `${owner} "${name}" environment`;
    if (completed < Math.max(requested, started, analyses.size)) {
      errors.add(`${environment} build did not finish before the check returned`);
    } else if (analyses.size !== completed || [...analyses.values()].some((finished) => !finished)) {
      errors.add(`${environment} did not use the Iterbar Vite plugin or did not finish its analysis; add iterbar() from @iterbar/vite to that environment's plugins`);
    }
  }
  if (errors.size > 0) return [...errors].join(". ");
  return collector.usedIterbar
    ? null
    : "the build did not use the Iterbar Vite plugin; add iterbar() from @iterbar/vite to the Vite config's plugins";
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
