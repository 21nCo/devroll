import { resolve } from "node:path";
import { createBuilder, type InlineConfig, type Plugin, type ResolvedConfig } from "vite";
import { describeUsage, isLeftover, noteUncoveredWorker, registerCheckGraph, runCheckBuild, startCheckGraph, type CheckCollector, type VariantsUsage } from "./usage.js";

export { isLeftover, type VariantsUsage } from "./usage.js";

export interface CheckOptions {
  /**
   * The app's Vite root, over its config's `root`. Without it the build is `vite build`'s in the current directory: its
   * config's `root`, or the directory itself.
   */
  readonly root?: string;
  /** Its Vite config file, or `false` for none; Vite finds `vite.config.*` in the root by default. */
  readonly configFile?: string | false;
  /** The Vite mode; `production` by default, as `vite build`. */
  readonly mode?: string;
  /** More Vite config, merged in as `vite build`'s command-line options are. */
  readonly inlineConfig?: InlineConfig;
}

export interface CheckResult {
  /** Whether no slot has more than one variant, and the analysis ran. */
  readonly passed: boolean;
  /** Every `Variants` usage found, in file order. */
  readonly usages: readonly VariantsUsage[];
  /** The usages with more than one variant, or whose variants cannot be read. */
  readonly leftovers: readonly VariantsUsage[];
  /** Why the check could not run (the build failed, or no build used the plugin), or null. */
  readonly error: string | null;
  /** What `iterbar check` prints. */
  readonly report: string;
}

function byLocation(a: VariantsUsage, b: VariantsUsage): number {
  return a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function report(usages: readonly VariantsUsage[], leftovers: readonly VariantsUsage[], error: string | null): string {
  if (error !== null) return `iterbar check failed: ${error}\n`;
  if (leftovers.length === 0) {
    return usages.length === 0
      ? "iterbar check passed: the checked builds have no Variants slots.\n"
      : `iterbar check passed: ${plural(usages.length, "Variants usage")}, each with a single variant.\n`;
  }
  const lines = leftovers.map((usage) => `  ${describeUsage(usage)}`);
  return `iterbar check failed: ${plural(leftovers.length, "Variants usage")} still ${leftovers.length === 1 ? "has" : "have"} more than one variant `
    + `(one whose variants cannot be read statically counts as more than one):\n${lines.join("\n")}\n`
    + "Choose a winner for each slot in the Iterbar bar and let your agent collapse it to that variant.\n";
}

class UncoveredBuild extends Error {}

/**
 * The check's own plugin identifies its Rollup graph and clears watch in this config.
 * Vite's config merge skips a null inline watch value, so clear it in the config hooks instead.
 */
function checkPlugin(collector: CheckCollector): Plugin {
  return {
    name: "iterbar-check",
    enforce: "post",
    config(config) {
      if (config.build) config.build.watch = null;
      for (const environment of Object.values(config.environments ?? {})) if (environment.build) environment.build.watch = null;
    },
    configEnvironment(_name, environment) {
      if (environment.build) environment.build.watch = null;
    },
    options: {
      order: "pre",
      handler() {
        startCheckGraph(collector, this.environment);
      },
    },
    buildStart: {
      order: "pre",
      handler() {
        registerCheckGraph(collector, this.environment, this.getModuleInfo);
      },
    },
  };
}

interface WorkerObservation {
  readonly view: ResolvedConfig["worker"];
  restore(): void;
}

function observeWorkerBuilds(collector: CheckCollector, config: ResolvedConfig): WorkerObservation {
  const worker = config.worker;
  type Factory = typeof worker.plugins;
  let override: Factory | undefined;
  let original = worker.plugins;
  const observe = (factory: Factory): Factory => (bundleChain) => {
    noteUncoveredWorker(collector, config);
    return factory(bundleChain);
  };
  let factory = observe(original);
  const view: ResolvedConfig["worker"] = {
    get format() {
      return worker.format;
    },
    set format(format) {
      worker.format = format;
    },
    get rollupOptions() {
      return worker.rollupOptions;
    },
    set rollupOptions(rollupOptions) {
      worker.rollupOptions = rollupOptions;
    },
    get plugins() {
      const current = override ?? worker.plugins;
      if (current !== original) {
        original = current;
        factory = observe(current);
      }
      return factory;
    },
    set plugins(plugins) {
      override = plugins;
    },
  };
  config.worker = view;
  return {
    view,
    restore() {
      if (config.worker !== view) return;
      config.worker = override && override !== worker.plugins ? { ...worker, plugins: override } : worker;
    },
  };
}

/**
 * `iterbar check`: builds the app as `vite build` does (its config, plugins and output). The Iterbar plugin records
 * `Variants` usage in graphs built by the check's own builder. It passes when every usage has exactly one
 * variant. A usage whose variants cannot be read statically counts as more than one, and so does a build that never
 * ran the Iterbar plugin: the check fails closed.
 */
export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const collector: CheckCollector = { builds: 0, pending: 0, uncoveredWorker: false, usages: new Map(), closed: false };
  const workerObservations = new Map<ResolvedConfig, WorkerObservation>();
  let error: string | null = null;
  try {
    const builder = await createBuilder({
      logLevel: "warn",
      ...options.inlineConfig,
      plugins: [...(options.inlineConfig?.plugins ?? []), checkPlugin(collector)],
      ...(options.root === undefined ? {} : { root: resolve(options.root) }),
      ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    }, null);
    if (builder.config.getSortedPlugins("writeBundle").some((plugin) => plugin.name === "vite-plugin-sveltekit-compile")) {
      throw new UncoveredBuild("SvelteKit's client build isn't covered by iterbar check yet");
    }
    const build = builder.build;
    const checkedBuild: typeof build = (environment) => {
      if (collector.closed) return build.call(builder, environment);
      const workerConfigs = new Set([environment.getTopLevelConfig()]);
      // A shared Vite worker plugin uses the main builder config it was created with.
      if (builder.config.builder?.sharedPlugins) workerConfigs.add(builder.config);
      const requested = runCheckBuild(collector, environment, workerConfigs, async () => {
        // A late config hook can restore watch. Reject it before Vite can start a watcher.
        if (environment.config.build.watch) {
          throw new Error(`build.watch is still on for the ${environment.name} build; iterbar check builds once`);
        }
        // Vite awaits configResolved hooks before returning the builder.
        for (const config of workerConfigs) {
          const observation = workerObservations.get(config);
          if (observation?.view === config.worker) continue;
          observation?.restore();
          workerObservations.set(config, observeWorkerBuilds(collector, config));
        }
        return build.call(builder, environment);
      });
      // Keep an unawaited build rejection from terminating the process.
      void requested.catch(() => {});
      return requested;
    };
    builder.build = checkedBuild;
    try {
      await builder.buildApp();
    } finally {
      if (builder.build === checkedBuild) builder.build = build;
    }
    if (collector.failure) {
      throw collector.failure.cause;
    } else if (collector.pending > 0) {
      error = "the app builder returned before all requested builds finished";
    } else if (collector.uncoveredWorker) {
      error = "Vite's worker build isn't covered by iterbar check yet";
    } else if (collector.builds === 0) {
      error = "the build did not use the Iterbar Vite plugin; add iterbar() from @iterbar/vite to the Vite config's plugins";
    }
  } catch (cause) {
    error = cause instanceof UncoveredBuild
      ? cause.message
      : `the build failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  } finally {
    collector.closed = true;
    for (const observation of workerObservations.values()) observation.restore();
  }
  const usages = [...collector.usages.values()].sort(byLocation);
  const leftovers = usages.filter(isLeftover);
  return { passed: error === null && leftovers.length === 0, usages, leftovers, error, report: report(usages, leftovers, error) };
}
