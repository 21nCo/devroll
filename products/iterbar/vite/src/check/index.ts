import { resolve } from "node:path";
import { createBuilder, type InlineConfig, type Plugin } from "vite";
import { CHECK_API, describeUsage, inCheck, isLeftover, type CheckCollector, type VariantsUsage } from "./usage.js";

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
      ? "iterbar check passed: the build has no Variants slots.\n"
      : `iterbar check passed: ${plural(usages.length, "Variants usage")}, each with a single variant.\n`;
  }
  const lines = leftovers.map((usage) => `  ${describeUsage(usage)}`);
  return `iterbar check failed: ${plural(leftovers.length, "Variants usage")} still ${leftovers.length === 1 ? "has" : "have"} more than one variant `
    + `(one whose variants cannot be read statically counts as more than one):\n${lines.join("\n")}\n`
    + "Choose a winner for each slot in the Iterbar bar and let your agent collapse it to that variant.\n";
}

/**
 * The check's own plugin. It carries the check's collector in its `api`, where the Iterbar plugin copies of the build it
 * requested find it ({@link CHECK_API}), and keeps the check to one build that ends: the app's `build.watch`, top-level
 * or of an environment, is turned off after every other plugin's config hooks (Vite's config merge skips a `null`, so
 * an inline `build.watch: null` cannot).
 */
function checkPlugin(collector: CheckCollector): Plugin {
  return {
    name: "iterbar-check",
    enforce: "post",
    api: { [CHECK_API]: collector },
    config(config) {
      if (config.build) config.build.watch = null;
      for (const environment of Object.values(config.environments ?? {})) if (environment.build) environment.build.watch = null;
    },
    configEnvironment(_name, environment) {
      if (environment.build) environment.build.watch = null;
    },
  };
}

/**
 * `iterbar check`: builds the app as `vite build` does (its config, plugins and output), with the Iterbar plugin's
 * analysis recording every `Variants` usage the framework compilers read. It passes when every usage has exactly one
 * variant. A usage whose variants cannot be read statically counts as more than one, and so does a build that never
 * ran the Iterbar plugin: the check fails closed.
 */
export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const collector: CheckCollector = { builds: 0, usages: new Map(), closed: false };
  let error: string | null = null;
  try {
    await inCheck(collector, async () => {
      const builder = await createBuilder({
        logLevel: "warn",
        ...options.inlineConfig,
        plugins: [...(options.inlineConfig?.plugins ?? []), checkPlugin(collector)],
        ...(options.root === undefined ? {} : { root: resolve(options.root) }),
        ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
        ...(options.mode === undefined ? {} : { mode: options.mode }),
      }, null);
      // A watching build would return before it compiles, and never end.
      const watching = Object.values(builder.environments).filter((environment) => environment.config.build.watch);
      if (watching.length > 0) {
        error = `build.watch is still on for the ${watching.map((environment) => environment.name).join(", ")} build; iterbar check builds once`;
      } else {
        await builder.buildApp();
      }
      if (error === null && collector.builds === 0) {
        error = "the build did not use the Iterbar Vite plugin; add iterbar() from @iterbar/vite to the Vite config's plugins";
      }
    });
  } catch (cause) {
    error = `the build failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  } finally {
    // A build that ends after this, such as one a plugin's callback starts later in the check's scope, is not the check's.
    collector.closed = true;
  }
  const usages = [...collector.usages.values()].sort(byLocation);
  const leftovers = usages.filter(isLeftover);
  return { passed: error === null && leftovers.length === 0, usages, leftovers, error, report: report(usages, leftovers, error) };
}
