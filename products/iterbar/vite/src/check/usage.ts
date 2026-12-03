import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getCallSites, stripVTControlCharacters } from "node:util";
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
  readonly initializing: Set<BuildEnvironment>;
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
const INSTRUMENTED = Symbol.for("@iterbar/vite/check-instrumented-environments");
export const CHECK_ANALYSIS_PLUGIN = Symbol.for("@iterbar/vite/check-analysis-plugin");

function instrumentedEnvironments(): WeakSet<BuildEnvironment> {
  const holder = globalThis as { [INSTRUMENTED]?: WeakSet<BuildEnvironment> };
  return holder[INSTRUMENTED] ??= new WeakSet<BuildEnvironment>();
}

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
    const pluginProperty = Object.getOwnPropertyDescriptor(prototype, "plugins");
    const inheritedPlugins = Object.getPrototypeOf(prototype) as object;
    const trackedPlugins = function (this: BuildEnvironment): BuildEnvironment["plugins"] {
      const owner = activeCheck();
      if (owner && !owner.configs.has(this.getTopLevelConfig()) && !instrumentedEnvironments().has(this)) {
        // A child may use a builder that was initialized before the check began.
        trackEnvironment(owner, this);
        const plugins = this.plugins;
        return isVitePluginSnapshot() ? withTracker(plugins, this.getTopLevelConfig().isWorker) : plugins;
      }
      if (pluginProperty) {
        return (pluginProperty.get ? pluginProperty.get.call(this) : pluginProperty.value) as BuildEnvironment["plugins"];
      }
      return Reflect.get(inheritedPlugins, "plugins", this) as BuildEnvironment["plugins"];
    };
    Object.defineProperty(prototype, "plugins", { configurable: true, get: trackedPlugins });
    const trackedInit = function (this: BuildEnvironment) {
      const owner = activeCheck();
      if (!owner || instrumentedEnvironments().has(this)) return init.call(this);
      trackEnvironment(owner, this);
      return initializeEnvironment(owner, this, init);
    };
    prototype.init = trackedInit;
    hook = prototype[ENVIRONMENT_HOOK] = {
      users: 0,
      restore() {
        if (prototype.init === trackedInit) prototype.init = init;
        if (Object.getOwnPropertyDescriptor(prototype, "plugins")?.get === trackedPlugins) {
          if (pluginProperty) Object.defineProperty(prototype, "plugins", pluginProperty);
          else Reflect.deleteProperty(prototype, "plugins");
        }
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

interface WatchGuard {
  readonly active: WeakSet<CheckCollector>;
  readonly resumed: WeakSet<CheckCollector>;
}

const WATCH_GUARDS = Symbol.for("@iterbar/vite/check-watch-guards");

function guardWatch(collector: CheckCollector, options: BuildOptions, resumed = false): BuildOptions {
  const holder = globalThis as { [WATCH_GUARDS]?: WeakMap<BuildOptions, WatchGuard> };
  const guards = holder[WATCH_GUARDS] ??= new WeakMap<BuildOptions, WatchGuard>();
  let guard = guards.get(options);
  if (!guard) {
    const descriptor = Object.getOwnPropertyDescriptor(options, "watch");
    const canGuard = descriptor ? descriptor.configurable : Object.isExtensible(options);
    if (!canGuard) {
      if (options.watch) throw new Error("build.watch cannot be disabled on these build options");
      return options;
    }
    const shared: WatchGuard = { active: new WeakSet(), resumed: new WeakSet() };
    let watch = options.watch;
    Object.defineProperty(options, "watch", {
      configurable: true,
      enumerable: true,
      get() {
        const owner = checkScope();
        return owner && (owner.closed ? shared.resumed.has(owner) : shared.active.has(owner)) ? null : watch;
      },
      set: (value: typeof watch) => { watch = value; },
    });
    guards.set(options, guard = shared);
  }
  if (resumed) {
    guard.resumed.add(collector);
    const resumedScopes = guard.resumed;
    queueMicrotask(() => resumedScopes.delete(collector));
  } else {
    guard.active.add(collector);
  }
  return options;
}

function isBuildStart(message: string, environment: BuildEnvironment): boolean {
  const plain = stripVTControlCharacters(message);
  return plain.startsWith("vite v")
    && plain.endsWith(`building ${environment.name} environment for ${environment.config.mode}...`);
}

/** Vite 7 logs the build start before resolving its input options or choosing watch. */
function guardResumedBuild(collector: CheckCollector, environment: BuildEnvironment): void {
  const { logger } = environment;
  const info = logger.info;
  logger.info = function (this: typeof logger, message, options) {
    if (checkScope() === collector && isBuildStart(message, environment)) {
      logger.info = info;
      // Vite selects the build path synchronously, before it can return control to a retry.
      guardWatch(collector, environment.config.build, true);
    }
    info.call(this, message, options);
  };
}

/** Only Vite 7's direct Rollup snapshot reads need the tracker, including a pre-created child's first read. */
function isVitePluginSnapshot(): boolean {
  const caller = getCallSites(3, { sourceMap: false })[2];
  return Boolean(caller && (caller.functionName === "resolveRollupOptions" || caller.functionName === "bundleWorkerEntry")
    && /[\\/]vite[\\/]dist[\\/]node[\\/]chunks[\\/]/.test(caller.scriptName));
}

function withTracker(plugins: readonly Plugin[], worker: boolean): readonly Plugin[] {
  const userPlugins = plugins.filter((plugin) => !isBuildTracker(plugin));
  // Let the worker tracker see changes from earlier options hooks.
  return worker ? [...userPlugins, trackBuild] : [trackBuild, ...userPlugins];
}

/** A non-configurable plugins property cannot supply a different array for Vite's snapshot. */
function trackSealedPluginSnapshot(plugins: readonly Plugin[]): void {
  const original = Object.getOwnPropertyDescriptor(plugins, "map");
  const map = plugins.map;
  const snapshotMap: typeof map = function <T>(
    this: readonly Plugin[],
    callback: (plugin: Plugin, index: number, list: readonly Plugin[]) => T,
    thisArg?: unknown,
  ) {
    const mapped = Reflect.apply(map, this, [callback, thisArg]) as T[];
    if (this === plugins && isVitePluginSnapshot()) mapped.unshift(callback.call(thisArg, trackBuild, plugins.length, plugins));
    return mapped;
  };
  Object.defineProperty(plugins, "map", {
    configurable: true, enumerable: original?.enumerable ?? false, writable: true, value: snapshotMap,
  });
  queueMicrotask(() => {
    const descriptor = Object.getOwnPropertyDescriptor(plugins, "map");
    if (!descriptor?.configurable || descriptor.value !== snapshotMap) return;
    if (original) Object.defineProperty(plugins, "map", original);
    else Reflect.deleteProperty(plugins, "map");
  });
}

function trackEnvironment(collector: CheckCollector, environment: BuildEnvironment): void {
  const instrumented = instrumentedEnvironments();
  if (activeCheck() !== collector || instrumented.has(environment)) return;
  instrumented.add(environment);

  const original = Object.getOwnPropertyDescriptor(environment, "plugins");
  if (original?.configurable === false) {
    const config = environment.config;
    let build = config.build;
    Object.defineProperty(config, "build", {
      configurable: true,
      enumerable: true,
      get: () => {
        const owner = activeCheck();
        return owner ? guardWatch(owner, build) : build;
      },
      set: (value: typeof build) => { build = value; },
    });
  } else {
    // Vite reads the current plugin list during build input setup, before choosing watch mode.
    const prototype = Object.getPrototypeOf(environment) as object;
    let descriptor = original;
    for (let current: object | null = prototype; current && !descriptor; current = Object.getPrototypeOf(current) as object | null) {
      descriptor = Object.getOwnPropertyDescriptor(current, "plugins");
    }
    const readPlugins = original?.get ?? (original ? () => original.value : () => Reflect.get(prototype, "plugins", environment));
    const writePlugins = descriptor?.set ?? (original?.writable ? (value: BuildEnvironment["plugins"]) => { original.value = value; } : undefined);
    Object.defineProperty(environment, "plugins", {
      configurable: true,
      enumerable: original?.enumerable ?? false,
      set: writePlugins,
      get() {
        const plugins = readPlugins.call(environment) as BuildEnvironment["plugins"];
        const owner = activeCheck();
        if (!owner) return plugins;
        guardWatch(owner, environment.config.build);
        return isVitePluginSnapshot() ? withTracker(plugins, environment.getTopLevelConfig().isWorker) : plugins;
      },
    });
  }

  if (environment.getTopLevelConfig().isWorker) return;

  if (original?.configurable === false) {
    const { logger } = environment;
    const info = logger.info;
    logger.info = function (this: typeof logger, message, options) {
      info.call(this, message, options);
      if (activeCheck() && isBuildStart(message, environment)) {
        const plugins = environment.plugins;
        if (!plugins.some(isBuildTracker) && Object.isExtensible(plugins) && Object.getOwnPropertyDescriptor(plugins, "map")?.configurable !== false) {
          trackSealedPluginSnapshot(plugins);
        } else if (!plugins.some((plugin) => isBuildTracker(plugin) || CHECK_ANALYSIS_PLUGIN in plugin)) {
          throw new Error(`cannot track the "${environment.name}" environment's immutable plugin list`);
        }
      }
    };
  }

  const initialize = environment.init;
  environment.init = function () {
    const owner = activeCheck();
    return owner ? initializeEnvironment(owner, this, initialize) : initialize.call(this);
  };
  trackBuildCompletion(environment);
}

const COMPLETION_HOOKS = Symbol.for("@iterbar/vite/check-build-completion");

function trackBuildCompletion(environment: BuildEnvironment): void {
  const holder = globalThis as { [COMPLETION_HOOKS]?: WeakSet<BuildEnvironment> };
  const tracked = holder[COMPLETION_HOOKS] ??= new WeakSet<BuildEnvironment>();
  if (tracked.has(environment)) return;
  tracked.add(environment);
  // Vite sets isBuilt only after output and closeBundle finish. A detached build can finish analysis
  // and leave other hooks pending when the app builder returns.
  let built = environment.isBuilt;
  Object.defineProperty(environment, "isBuilt", {
    configurable: true,
    enumerable: true,
    get: () => built,
    set: (value: boolean) => {
      built = value;
      const owner = activeCheck();
      if (value && owner) {
        const record = owner.environments.get(environment);
        if (record) record.completed += 1;
      }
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
    guardResumedBuild(collector, environment);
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

const CHECK_BUILD_TRACKER = Symbol.for("@iterbar/vite/check-build-tracker");

function isBuildTracker(plugin: Plugin): boolean {
  return CHECK_BUILD_TRACKER in plugin;
}

async function hasPluginMarker(option: Rollup.InputPluginOption, marker: symbol): Promise<boolean> {
  const plugin = await option;
  if (!plugin) return false;
  if (!Array.isArray(plugin)) return marker in plugin;
  return (await Promise.all(plugin.map((entry) => hasPluginMarker(entry, marker)))).some(Boolean);
}

const CHECK_GRAPH = Symbol.for("@iterbar/vite/check-graph");

async function graphOptions(
  collector: CheckCollector,
  environment: BuildEnvironment,
  options: Rollup.InputOptions,
  deferToTracker = false,
): Promise<Rollup.InputOptions | undefined> {
  const plugins = Array.isArray(options.plugins) ? options.plugins : [options.plugins];
  const record = checkEnvironment(collector, environment);
  // A promised plugin list can outlive the check, so count the attempt before inspecting it.
  record.started += 1;
  if ((deferToTracker && await hasPluginMarker(plugins, CHECK_BUILD_TRACKER)) || await hasPluginMarker(plugins, CHECK_GRAPH)) {
    record.started -= 1;
    return;
  }
  if (activeCheck() !== collector) return;
  if (deferToTracker && !record.worker) trackBuildCompletion(environment);
  const transformed = new Set<string>();
  const graph: Rollup.Plugin & { [CHECK_GRAPH]: true } = {
    [CHECK_GRAPH]: true,
    name: `iterbar:check-graph:${randomUUID()}`,
    shouldTransformCachedModule: { order: "pre", handler: () => true },
    transform(_code, id) {
      transformed.add(id);
    },
    moduleParsed({ id }) {
      // A later options hook can restore a cache and let another plugin prefer its transforms.
      if (activeCheck() === collector && !transformed.has(id)) {
        this.error(`iterbar check cannot analyse a cached transform for ${id}. Disable the Rollup cache for this build.`);
      }
    },
    buildStart: {
      order: "pre",
      handler() {
        if (activeCheck() !== collector || collector.graphs.has(this.getModuleInfo)) return;
        const record = checkEnvironment(collector, environment);
        record.analyses.set(this.getModuleInfo, false);
        collector.graphs.set(this.getModuleInfo, record);
      },
    },
  };
  const scoped = [graph, ...plugins.map((plugin) => scopeCompilerTransforms(plugin, collector))];
  if (record.worker) {
    // Vite does not set isBuilt for workers. Register one completion hook with each graph.
    scoped.push({
      name: `iterbar:check-worker-completion:${randomUUID()}`,
      closeBundle: {
        order: "post",
        sequential: true,
        handler() {
          if (activeCheck() === collector) record.completed += 1;
        },
      },
    });
  }
  // This graph has no compiler evidence for modules transformed by another build.
  return { ...options, cache: false, plugins: scoped };
}

/** A custom environment can supply its own fixed plugin list, with or without the tracker. */
export function trackExistingBuild(environment: BuildEnvironment, options: Rollup.InputOptions): Promise<Rollup.InputOptions | undefined> | undefined {
  const collector = activeCheck();
  if (collector) return graphOptions(collector, environment, options, true);
}

const trackBuild: Plugin & { [CHECK_BUILD_TRACKER]: true } = {
  [CHECK_BUILD_TRACKER]: true,
  // A user options hook can select its own plugins by name, even in a frozen list.
  name: `iterbar:check-build:${randomUUID()}`,
  options: {
    order: "pre",
    handler(options) {
      const environment = this.environment;
      if (environment.mode !== "build") return;
      const collector = activeCheck();
      if (!collector) return;
      // Earlier Rollup options hooks can extend the resolved list with nested or conditional plugins.
      return graphOptions(collector, environment, options);
    },
  },
  buildEnd(error) {
    const collector = activeCheck();
    const environment = this.environment;
    if (error || !collector || environment.mode !== "build") return;
    const record = collector.graphs.get(this.getModuleInfo);
    if (!record || record.requested > 0 || environment.getTopLevelConfig().plugins.some((plugin) => CHECK_ANALYSIS_PLUGIN in plugin)) return;

    // Some frameworks start generated builds with a private config, such as SvelteKit's service
    // worker. Prove their graph has no Iterbar usages without claiming any uncompiled usage is safe.
    if (collector.graphHasNoVariants(this, environment)) record.analyses.set(this.getModuleInfo, true);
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
