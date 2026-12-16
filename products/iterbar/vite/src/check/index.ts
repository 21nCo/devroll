import { resolve } from "node:path";
import { createBuilder, type InlineConfig, type Plugin } from "vite";
import { VariantsAnalysis } from "./analysis.js";
import { describeControlsLeftover, findDevControls, type ControlsLeftover } from "./controls.js";
import { coverBuild } from "./output.js";
import {
  checkScope, describeUsage, inCheckBuild, isLeftover, mergeUsage, usageKey, workerProbe, type BuildReport, type CheckScope, type OutputFile,
  type VariantsUsage,
} from "./usage.js";

export { DEV_CONTROLS_REGISTRY_MARKER, type ControlsLeftover } from "./controls.js";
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
  /**
   * Whether no slot has more than one variant, no output file carries the dev controls registry, every build succeeded,
   * and the check covered every output.
   */
  readonly passed: boolean;
  /** Every `Variants` usage found, in file order; with an error, those whose analysis finished, even in a build that then failed. */
  readonly usages: readonly VariantsUsage[];
  /** The usages with more than one variant, or whose variants cannot be read. */
  readonly leftovers: readonly VariantsUsage[];
  /** The output files of the finished builds that still carry the `@iterbar/controls` registry, or cannot be read. */
  readonly controls: readonly ControlsLeftover[];
  /**
   * Why the check could not pass whatever the usages: a build failed, or an output it cannot cover (a build or worker
   * no analysis read that may use Variants), one per line; or null.
   */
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

function controlsReport(controls: readonly ControlsLeftover[]): string {
  if (controls.length === 0) return "";
  return `${plural(controls.length, "output file")} still ${controls.length === 1 ? "carries" : "carry"} Iterbar dev controls:\n`
    + `${controls.map((leftover) => `  ${describeControlsLeftover(leftover)}`).join("\n")}\n`
    + "Import dev controls only from @iterbar/controls, which a build with iterbar() from @iterbar/vite (or the package's "
    + "production export condition) resolves to a module with no registry.\n";
}

function report(usages: readonly VariantsUsage[], leftovers: readonly VariantsUsage[], controls: readonly ControlsLeftover[], error: string | null): string {
  if (error !== null) {
    // What the finished builds found stays in the report.
    const found = leftovers.length === 0 ? "" : `${plural(leftovers.length, "Variants usage")} found so far still `
      + `${leftovers.length === 1 ? "has" : "have"} more than one variant:\n${leftovers.map((usage) => `  ${describeUsage(usage)}`).join("\n")}\n`;
    return `iterbar check failed: ${error}\n${found}${controlsReport(controls)}`;
  }
  if (leftovers.length === 0 && controls.length > 0) return `iterbar check failed: ${controlsReport(controls)}`;
  if (leftovers.length === 0) {
    return usages.length === 0
      ? "iterbar check passed: the build has no Variants slots.\n"
      : `iterbar check passed: ${plural(usages.length, "Variants usage")}, each with a single variant.\n`;
  }
  const lines = leftovers.map((usage) => `  ${describeUsage(usage)}`);
  return `iterbar check failed: ${plural(leftovers.length, "Variants usage")} still ${leftovers.length === 1 ? "has" : "have"} more than one variant `
    + `(one whose variants cannot be read statically counts as more than one):\n${lines.join("\n")}\n`
    + "Choose a winner for each slot in the Iterbar bar and let your agent collapse it to that variant.\n"
    + controlsReport(controls);
}

/**
 * The check's own plugin. It keeps the check to builds that end: the app's `build.watch`, top-level or of an
 * environment, is turned off after every other plugin's config hooks (Vite's config merge skips a `null`, so an inline
 * `build.watch: null` cannot). It adds the {@link workerProbe} to the worker plugins, which Vite merges with the app's.
 */
function checkPlugin(): Plugin {
  return {
    name: "iterbar-check",
    enforce: "post",
    config(config) {
      if (config.build) config.build.watch = null;
      for (const environment of Object.values(config.environments ?? {})) if (environment.build) environment.build.watch = null;
      return { worker: { plugins: () => [workerProbe] } };
    },
    configEnvironment(_name, environment) {
      if (environment.build) environment.build.watch = null;
    },
  };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The files of what `builder.build` returned: one output, several (an output array), or a watcher, which has none. */
function outputFiles(result: unknown): OutputFile[] {
  return (Array.isArray(result) ? result : [result]).flatMap((item: unknown) => {
    const output = (item as { output?: unknown } | null)?.output;
    return Array.isArray(output) ? output as OutputFile[] : [];
  });
}

/**
 * `iterbar check`: builds the app as `vite build` does (its config, plugins and output), each requested build in turn,
 * and reads every `Variants` usage of Vite's final output from the Iterbar plugin's analysis of the build that made it:
 * each build the check runs, each build one of them starts (SvelteKit's client build) and each worker they bundle. It
 * passes when every usage has exactly one variant. A usage whose variants cannot be read statically counts as more than
 * one, and an output no analysis read fails the check unless it shows no use of an Iterbar package: the check fails
 * closed. A failed build fails it too; the usages of the builds that finished stay in the result. It also fails, naming
 * the file, when any output of a finished build still carries the `@iterbar/controls` registry (its marker string):
 * production output has no dev controls.
 */
export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const found = new Map<string, VariantsUsage>();
  const problems: string[] = [];
  const controls: ControlsLeftover[] = [];
  const analysis = new VariantsAnalysis();
  let error: string | null = null;
  let closed = false;
  try {
    const builder = await createBuilder({
      logLevel: "warn",
      ...options.inlineConfig,
      plugins: [...(options.inlineConfig?.plugins ?? []), checkPlugin()],
      ...(options.root === undefined ? {} : { root: resolve(options.root) }),
      ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    }, null);
    // A watching build would return before it compiles, and never end.
    const watching = Object.values(builder.environments).filter((environment) => environment.config.build.watch);
    if (watching.length > 0) {
      error = `build.watch is still on for the ${watching.map((environment) => environment.name).join(", ")} build; iterbar check builds once`;
    } else {
      // The check owns this builder: its builds run one at a time, each in its own scope, however the app's builder
      // requests them (together with Promise.all, or without waiting).
      const build = builder.build.bind(builder);
      let queue: Promise<unknown> = Promise.resolve();
      /** This check, which its builds' scopes name, and the worker reports of its finished builds. */
      const check = {};
      const workers: BuildReport[] = [];
      /** The builds a hook of a running build requested, which were refused, and those that ran. */
      const refused = new Set<{ readonly name: string }>();
      const built = new Set<{ readonly name: string }>();
      const collect = (coverage: { usages: readonly VariantsUsage[] }) => {
        for (const usage of coverage.usages) found.set(usageKey(usage), mergeUsage(found.get(usageKey(usage)), usage));
      };
      builder.build = (environment) => {
        // A build that a running build of the check requests (from one of its hooks) would wait for the build it runs
        // in, which waits for it: refused, by name.
        if (checkScope()?.check === check) {
          refused.add(environment);
          const refusal = Promise.reject(new Error(`the ${environment.name} build was requested while another build of the check ran; iterbar check runs builds one at a time`));
          refusal.catch(() => {});
          return refusal as ReturnType<typeof build>;
        }
        const run = queue.then(async () => {
          if (closed) throw new Error(`iterbar check returned before the ${environment.name} build`);
          // A late config hook can turn watch on again: refused before Vite starts a watcher, and the check fails even
          // when the app's builder ignores the refusal.
          if (environment.config.build.watch) {
            const refusal = `build.watch is still on for the ${environment.name} build; iterbar check builds once`;
            error ??= refusal;
            throw new Error(refusal);
          }
          const scope: CheckScope = { open: true, check, reports: [] };
          try {
            const result = await inCheckBuild(scope, () => build(environment));
            scope.open = false;
            const coverage = coverBuild(scope, environment, outputFiles(result), analysis, workers);
            workers.push(...scope.reports.filter((report) => report.worker));
            built.add(environment);
            collect(coverage);
            problems.push(...coverage.problems);
            controls.push(...findDevControls(coverage.outputs));
            return result;
          } catch (cause) {
            // The usages the build's analysis and the builds it started had finished stay in the result; the next
            // requested build still runs.
            scope.open = false;
            collect(coverBuild(scope, environment, [], analysis, workers));
            // With no output to match them to, the workers whose analysis finished keep their usages too.
            for (const report of scope.reports) if (report.worker && report.usages) collect({ usages: [...report.usages.values()].flat() });
            error ??= `the ${environment.name} build failed: ${message(cause)}`;
            throw cause;
          } finally {
            scope.open = false;
          }
        });
        queue = run.catch(() => {});
        return run;
      };
      try {
        await builder.buildApp();
      } catch (cause) {
        error ??= `the build failed: ${message(cause)}`;
      }
      // Every build the app's builder requested ends before the check returns, awaited or not.
      for (let pending = null as Promise<unknown> | null; pending !== queue;) {
        pending = queue;
        await pending;
      }
      if (error === null && built.size === 0) error = "the app's builder requested no build";
      // A refused build that never ran after all is one the check did not cover.
      for (const environment of refused) if (!built.has(environment)) problems.push(`the ${environment.name} build was requested while another build of the check ran, and never ran`);
    }
  } catch (cause) {
    error ??= `the build failed: ${message(cause)}`;
  } finally {
    closed = true;
  }
  if (error === null && problems.length > 0) error = problems.join("\n");
  else if (problems.length > 0) error = [error, ...problems].join("\n");
  const usages = [...found.values()].sort(byLocation);
  const leftovers = usages.filter(isLeftover);
  return {
    passed: error === null && leftovers.length === 0 && controls.length === 0,
    usages, leftovers, controls, error, report: report(usages, leftovers, controls, error),
  };
}
