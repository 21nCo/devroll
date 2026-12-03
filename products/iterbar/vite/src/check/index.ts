import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type InlineConfig, type Plugin, type ResolvedConfig } from "vite";
import { describeUsage, isLeftover, finishCheckGraph, noteUncoveredWorker, registerCheckGraph, runCheckBuild, startCheckGraph, type CheckCollector, type VariantsUsage } from "./usage.js";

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

const SVELTEKIT_CLIENT = "SvelteKit's client build isn't covered by iterbar check yet";

/** Use Kit's own route analysis so we can refuse a secondary build before it starts. */
async function checkSvelteKitConfig(config: ResolvedConfig): Promise<void> {
  if (!config.getSortedPlugins("writeBundle").some((plugin) => plugin.name === "vite-plugin-sveltekit-compile")) return;
  const setup = config.plugins.find((plugin) => plugin.name === "vite-plugin-sveltekit-setup");
  const kitConfig = setup?.api?.options;
  const serviceWorker: unknown = kitConfig?.kit?.files?.serviceWorker;
  if (typeof serviceWorker !== "string") throw new UncoveredBuild(SVELTEKIT_CLIENT);

  let manifest: { nodes: { page_options?: { csr?: boolean } | null }[] };
  let workerEntry: string | null;
  try {
    const require = createRequire(join(config.root, "package.json"));
    const kit = dirname(require.resolve("@sveltejs/kit/package.json"));
    const [routes, files] = await Promise.all([
      import(pathToFileURL(join(kit, "src/core/sync/create_manifest_data/index.js")).href),
      import(pathToFileURL(join(kit, "src/utils/filesystem.js")).href),
    ]);
    manifest = routes.default({ config: kitConfig, cwd: config.root });
    workerEntry = files.resolve_entry(serviceWorker);
  } catch {
    // If Kit does not expose this analysis in its installed version, the check cannot confirm the build is SSR-only.
    throw new UncoveredBuild(SVELTEKIT_CLIENT);
  }
  if (!manifest.nodes.every((node) => node.page_options?.csr === false)) throw new UncoveredBuild(SVELTEKIT_CLIENT);
  if (workerEntry) throw new UncoveredBuild("SvelteKit's service worker build isn't covered by iterbar check yet");
}

/**
 * The check's own plugin identifies its Rollup graph and clears watch in this config.
 * Vite's config merge skips a null inline watch value, so clear it in the config hooks instead.
 */
function checkPlugin(collector: CheckCollector): Plugin {
  const workerProbe: Plugin = {
    name: "iterbar-check-worker",
    configResolved(config) {
      // Vite puts the config that owns its worker factory on the worker's resolved config.
      const { mainConfig } = config as ResolvedConfig & { mainConfig?: ResolvedConfig };
      if (config.isWorker && mainConfig) noteUncoveredWorker(collector, mainConfig);
    },
  };
  return {
    name: "iterbar-check",
    enforce: "post",
    config(config) {
      if (config.build) config.build.watch = null;
      for (const environment of Object.values(config.environments ?? {})) if (environment.build) environment.build.watch = null;
      // Vite appends these worker plugins to the app factory while merging the user config.
      return { worker: { plugins: () => [workerProbe] } };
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
    buildEnd: {
      order: "pre",
      handler() {
        finishCheckGraph(collector, this.environment, this.getModuleInfo);
      },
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
    await checkSvelteKitConfig(builder.config);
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
  }
  const usages = [...collector.usages.values()].sort(byLocation);
  const leftovers = usages.filter(isLeftover);
  return { passed: error === null && leftovers.length === 0, usages, leftovers, error, report: report(usages, leftovers, error) };
}
