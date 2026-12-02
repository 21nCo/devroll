import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { createBuilder, type InlineConfig, type Plugin } from "vite";
import { sourceRoot } from "../source/location.js";
import { moduleGraph, VariantsAnalysis } from "./analysis.js";
import { buildCheckError, describeUsage, inCheck, isLeftover, requestBuild, trackCheckBuilds, type CheckCollector, type VariantsUsage } from "./usage.js";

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
  /** Why the check could not run (a build failed or did not finish analysis), or null. */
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
      ? "iterbar check passed: the build has no Variants slots.\n"
      : `iterbar check passed: ${plural(usages.length, "Variants usage")}, each with a single variant.\n`;
  }
  const lines = leftovers.map((usage) => `  ${describeUsage(usage)}`);
  return `iterbar check failed: ${plural(leftovers.length, "Variants usage")} still ${leftovers.length === 1 ? "has" : "have"} more than one variant `
    + `(one whose variants cannot be read statically counts as more than one):\n${lines.join("\n")}\n`
    + "Choose a winner for each slot in the Iterbar bar and let your agent collapse it to that variant.\n";
}

/** Clear config-level watch settings early, then track each effective environment at its build boundary. */
function checkPlugin(): Plugin {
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
    configResolved: trackCheckBuilds,
  };
}

/**
 * `iterbar check`: builds the app as `vite build` does (its config, plugins and output), with the Iterbar plugin's
 * analysis recording every `Variants` usage the framework compilers read. It passes when every usage has exactly one
 * variant. A usage whose variants cannot be read statically counts as more than one, and so does a build that never
 * ran the Iterbar plugin: the check fails closed.
 */
export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const collector: CheckCollector = {
    configs: new WeakSet(),
    instrumented: new WeakSet(),
    initializing: new Set(),
    guardedOptions: new WeakSet(),
    environments: new Map(),
    usages: new Map(),
    graphs: new WeakMap(),
    compilerGraph: new AsyncLocalStorage(),
    graphHasNoVariants: (context, environment) =>
      !new VariantsAnalysis().mayLoadVariants(sourceRoot(environment.config.root), moduleGraph(context, environment)),
    usedIterbar: false,
    closed: false,
  };
  let error: string | null = null;
  try {
    await inCheck(collector, async () => {
      const builder = await createBuilder({
        logLevel: "warn",
        ...options.inlineConfig,
        plugins: [...(options.inlineConfig?.plugins ?? []), checkPlugin()],
        ...(options.root === undefined ? {} : { root: resolve(options.root) }),
        ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
        ...(options.mode === undefined ? {} : { mode: options.mode }),
      }, null);
      const build = builder.build.bind(builder);
      builder.build = (environment) => {
        requestBuild(collector, environment);
        return build(environment);
      };
      await builder.buildApp();
    });
  } catch (cause) {
    error = `the build failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
  error ??= buildCheckError(collector);
  const usages = [...collector.usages.values()].sort(byLocation);
  const leftovers = usages.filter(isLeftover);
  return { passed: error === null && leftovers.length === 0, usages, leftovers, error, report: report(usages, leftovers, error) };
}
