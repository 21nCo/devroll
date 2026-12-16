import { relative } from "node:path";
import { sourceRoot } from "../source/location.js";
import type { VariantsAnalysis } from "./analysis.js";
import type { LabelledOutput } from "./controls.js";
import type { BuildReport, CheckScope, OutputFile, VariantsUsage } from "./usage.js";

/** A module id Vite bundles as a worker: `w.ts?worker`, `w.ts?sharedworker&inline`, `w.ts?worker=&inline`. */
const WORKER_QUERY = /[?&](?:worker|sharedworker)(?:=[^&]*)?(?:&|$)/;
const INLINE_QUERY = /[?&]inline(?:=[^&]*)?(?:&|$)/;
/** A script among a build's emitted assets: a bundled worker, or code the check cannot see into. */
const SCRIPT_ASSET = /\.[cm]?js$/i;

/** The usages and coverage problems of one check-owned build, its builds and its workers, from their outputs. */
export interface BuildCoverage {
  readonly usages: readonly VariantsUsage[];
  readonly problems: readonly string[];
  /** Every output covered (the build's own, those of the builds it started and of their workers), by its report label. */
  readonly outputs: readonly LabelledOutput[];
}

/** One output the check covers: a check-owned build's, a build it started, or a bundled worker. */
interface Unit {
  readonly label: string;
  readonly root: string;
  readonly builtins: readonly (string | RegExp)[];
  readonly output: readonly OutputFile[];
  readonly usages: ReadonlyMap<string, readonly VariantsUsage[]> | null;
}

/** The entry chunk of a worker report's output, or null. */
function entryOf(report: BuildReport): OutputFile | null {
  return report.output?.find((file) => file.type === "chunk" && file.isEntry === true) ?? null;
}

/** The modules a unit's chunks render, and the external modules they import (anything that is not one of its chunks). */
function graphOf(output: readonly OutputFile[]): { modules: Set<string>; externals: Set<string> } {
  const chunks = new Set(output.filter((file) => file.type === "chunk").map((file) => file.fileName));
  const modules = new Set<string>();
  const externals = new Set<string>();
  for (const file of output) {
    if (file.type !== "chunk") continue;
    for (const id of Object.keys(file.modules ?? {})) modules.add(id);
    for (const imported of [...(file.imports ?? []), ...(file.dynamicImports ?? [])]) if (!chunks.has(imported)) externals.add(imported);
  }
  return { modules, externals };
}

/**
 * Whether any chunk of these outputs may load a file: its code names the file, or a chunk's code is not available. A
 * name with characters that a URL or a string literal may encode (a space, a quote, any non-ASCII letter) is assumed
 * loaded.
 */
function loads(outputs: readonly (readonly OutputFile[])[], fileName: string): boolean {
  const name = fileName.slice(fileName.lastIndexOf("/") + 1);
  if (!/^[\w.-]+$/.test(name)) return true;
  return outputs.some((output) => output.some((file) => file.type === "chunk" && (typeof file.code !== "string" || file.code.includes(name))));
}

/**
 * Why a unit's output may use Variants although no analysis read it, or null when the output itself shows it has none:
 * no module of an Iterbar package, and no external import that loads one (or cannot be read).
 */
function unanalysedUse(unit: Unit, modules: ReadonlySet<string>, externals: ReadonlySet<string>, analysis: VariantsAnalysis): string | null {
  for (const id of modules) {
    const name = analysis.packageOf(id);
    if (name !== null) return `it bundles ${name}`;
  }
  const root = sourceRoot(unit.root);
  for (const imported of externals) {
    const reason = analysis.outputLoad(imported, "", root, unit.builtins);
    if (reason !== null) return reason;
  }
  return null;
}

/**
 * Covers one build the check ran, from Vite's final output: its own (`output`), that of each build it started (which
 * must have finished), and that of each worker any of them bundles, matched by the worker's output file. Each output's
 * usages are those of the analysis of the build that made it. An output that no analysis
 * read passes only when it shows no use of an Iterbar package; a worker the check cannot match, or a build that did not
 * finish, is a problem.
 */
export function coverBuild(
  scope: CheckScope,
  environment: object & { readonly name: string; readonly config: { readonly root: string; readonly resolve: { readonly builtins: readonly (string | RegExp)[] } } },
  output: readonly OutputFile[],
  analysis: VariantsAnalysis,
  earlierWorkers: readonly BuildReport[] = [],
): BuildCoverage {
  const usages: VariantsUsage[] = [];
  const problems: string[] = [];
  const self = scope.reports.find((report) => report.environment === environment);
  const units: Unit[] = [{
    label: `the ${environment.name} build`,
    root: environment.config.root,
    builtins: environment.config.resolve.builtins,
    output,
    usages: self?.usages ?? null,
  }];
  let unfinished = false;
  for (const report of scope.reports) {
    if (report.worker || report === self) continue;
    const label = `the ${report.name} build of ${relative(environment.config.root, report.root) || "."} that the ${environment.name} build started`;
    if (report.usages === null || report.output === null || !report.done) {
      problems.push(`${label} did not finish before it`);
      unfinished = true;
      // What its analysis finished stays in the result, as for a check build that fails.
      if (report.usages !== null) for (const found of report.usages.values()) usages.push(...found);
    } else units.push({ label, root: report.root, builtins: report.builtins, output: report.output, usages: report.usages });
  }
  const own = scope.reports.filter((report) => report.worker);
  // By its files, a worker an earlier build of the check bundled counts too: Vite reuses a worker's bundle in a later
  // build of a shared config without running its hooks again, and the file names hash the worker's content. An inline
  // worker's entry path says nothing of the bundle, so only this build's own workers match it.
  const workers = [...own, ...earlierWorkers];
  const covered = new Set<BuildReport>();
  const cover = (unit: Unit, worker: BuildReport | undefined, what: string) => {
    if (worker === undefined || worker.output === null) {
      problems.push(`${unit.label} bundles the worker ${what}, whose output iterbar check cannot read`);
      return;
    }
    if (covered.has(worker)) return;
    covered.add(worker);
    units.push({ label: `the worker ${what} of ${unit.label}`, root: worker.root, builtins: worker.builtins, output: worker.output, usages: worker.usages });
  };
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!;
    const { modules, externals } = graphOf(unit.output);
    // An analysed build keeps every usage of its graph: a module that only re-exports Variants renders no code of its
    // own, so the output does not list it, yet its use fails closed.
    if (unit.usages !== null) {
      for (const found of unit.usages.values()) usages.push(...found);
    } else {
      const reason = unanalysedUse(unit, modules, externals, analysis);
      if (reason !== null) {
        problems.push(`${unit.label} has no Iterbar analysis, and its output may use Variants (${reason}); add iterbar() from @iterbar/vite to its plugins`);
      }
    }
    // A worker Vite emits is matched by any of its files (its entry, and the chunks it splits into), which Vite emits
    // as assets with no original file; a script copied as it is (`?url`, `new URL(…, import.meta.url)`) has one, and
    // is no bundled code. An inline worker is matched by its entry module.
    for (const file of unit.output) {
      if (file.type !== "asset" || (file.originalFileNames?.length ?? 0) > 0 || file.originalFileName) continue;
      // Any emitted file a worker produced, whatever its extension. A script no worker reported is one the check
      // cannot read when the unit's code loads it; one only the page loads (such as a service worker registration a
      // plugin writes into the HTML) is not part of the bundled code.
      const worker = workers.find((report) => report.output?.some((emitted) => emitted.fileName === file.fileName));
      // A worker can start another one: Vite emits both into the app's output, and only the first one's code names it.
      const code = [unit.output, ...own.map((report) => report.output ?? [])];
      if (worker !== undefined || (SCRIPT_ASSET.test(file.fileName) && loads(code, file.fileName))) cover(unit, worker, file.fileName);
    }
    for (const id of modules) {
      if (!WORKER_QUERY.test(id) || !INLINE_QUERY.test(id)) continue;
      const entry = id.split("?")[0]!;
      // A report not matched yet first: two builds of the scope may inline the same entry.
      const matching = own.filter((worker) => entryOf(worker)?.facadeModuleId === entry);
      cover(unit, matching.find((worker) => !covered.has(worker)) ?? matching[0], relative(unit.root, entry) || entry);
    }
  }
  // A started build that did not finish has no output to match its workers to: those whose analysis finished keep
  // their usages, as for a check build that fails.
  if (unfinished) for (const worker of own) if (!covered.has(worker) && worker.usages !== null) for (const found of worker.usages.values()) usages.push(...found);
  return { usages, problems, outputs: units.map(({ label, output: files }) => ({ label, output: files })) };
}
