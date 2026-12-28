import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ComposioLinearContextAdapter } from "../context-composio/index.js";
import {
  CODE_REFERENCES_ADAPTER_ID, CodeReferencesContextAdapter, codeReferencesOptions, effectiveRetention, FileArtifactStore, isPanelReport, displayStoredReport, harnessSecrets, runSecrets, loadPanelPolicy, sha256, verifyConfiguredTests, PANEL_REPORT_COPY_NAMES, panelReportCanceled, panelStructureIssues, PanelCoordinator, RepositoryMarkdownContextAdapter, renderMarkdownReport, renderPanelMarkdownReport,
  ReviewFnError, safeDirectory, safeRead, validateConfig, validatePolicy,
  type ArtifactStore, type CodeAnchor, type ContextAdapter, type ExecutionAdapter, type PanelHarnessAdapter, type PanelPolicy, type PanelReport, type ReviewFnConfig, type ReviewPolicy, type ReviewReport,
} from "../core/index.js";
import { isCommitId } from "../core/change.js";
import { preparePanelPolicy, type PanelPolicyLoadOptions, type ReviewConfigurationCheck } from "../core/panel/policy.js";
import { GitSourceControlAdapter } from "../github/index.js";
import { LEGACY_REVIEW_DIRECTORY, REVIEW_DIRECTORY, resolveReviewDirectory, reviewPathExists, reviewTreePath, type ReviewDirectory } from "../core/review-directory.js";
import { decideGate, gateExit, type LiveReview } from "../gate.js";
import { optional, parsePullRequest, required, type Flags } from "./arguments.js";
import { collectVerifiedAnchors, commandResult } from "./result.js";
import { createReviewSnapshot, freezeReview, removeSnapshot, resolveCommit, reviewStillCurrent, type FrozenReview } from "./snapshot.js";

export { optional, parseArguments, required, type Arguments, type Flags } from "./arguments.js";
export { createReviewSnapshot, resolveCommit, type ReviewSnapshot } from "./snapshot.js";

import { loadConfig, loadPolicy, loadTrustedConfigFromBase, loadTrustedPolicyFromBase, readRunConfigurationFile } from "./config.js";
import { LocalIsolatedExecutionAdapter } from "./execution.js";

export function trustedFromBase(flags: Flags, environment: NodeJS.ProcessEnv = process.env): boolean {
  return flags.has("trusted-config-from-base") || environment.GITHUB_ACTIONS === "true"
    || parsePullRequest(optional(flags, "pull-request") ?? environment.GITHUB_EVENT_PULL_REQUEST_NUMBER) !== undefined;
}

export function reviewDirectoryNotice(stderr: (text: string) => void): (directory: ReviewDirectory) => void {
  let printed = false;
  return directory => {
    if (directory !== LEGACY_REVIEW_DIRECTORY || printed) return;
    printed = true;
    stderr("Devroll is using the legacy .reviewfn folder. Move its review files to .devroll/review.\n");
  };
}

/** Load both files from the directory selected for their tree. */
export async function loadRunConfiguration(root: string, base: string, flags: Flags, environment: NodeJS.ProcessEnv = process.env, directory?: ReviewDirectory, signal?: AbortSignal, checkConfiguration?: ReviewConfigurationCheck, panel?: PanelPolicyLoadOptions): Promise<{ config: ReviewFnConfig; policy: ReviewPolicy; panelPolicy?: PanelPolicy }> {
  const trusted = trustedFromBase(flags, environment);
  const commit = trusted && !isCommitId(base) ? await resolveCommit(root, base, signal) : base;
  const selected = directory ?? await resolveReviewDirectory(root, trusted ? commit : undefined, signal);
  const file = (name: "config" | "policy") => {
    const explicit = optional(flags, name);
    if (explicit === undefined) return `${selected}/${name}.json`;
    const relative = trusted ? reviewTreePath(explicit) : path.relative(root, path.resolve(root, explicit)).split(path.sep).join("/");
    const other = selected === REVIEW_DIRECTORY ? LEGACY_REVIEW_DIRECTORY : REVIEW_DIRECTORY;
    if (relative.startsWith(`${other}/`)) throw new Error(`--${name} conflicts with the resolved review directory ${selected}.`);
    return trusted ? relative : explicit;
  };
  const configRelative = file("config");
  const policyRelative = file("policy");
  let config: ReviewFnConfig;
  let policy: ReviewPolicy;
  let panelPolicy: PanelPolicy | undefined;
  if (checkConfiguration) {
    const revision = trusted ? commit : undefined;
    const configFile = await readRunConfigurationFile(root, configRelative, revision, signal);
    const policyFile = await readRunConfigurationFile(root, policyRelative, revision, signal);
    const snapshot = panel && await preparePanelPolicy(panel, true);
    const files = [configFile, policyFile, ...(snapshot?.files ?? [])];
    for (const file of files) await checkConfiguration(file, files);
    config = validateConfig(JSON.parse(configFile.text));
    policy = validatePolicy(JSON.parse(policyFile.text));
    if (snapshot) panelPolicy = (await snapshot.parse()).policy;
  } else {
    config = trusted ? await loadTrustedConfigFromBase(root, commit, configRelative, signal) : await loadConfig(path.resolve(root, configRelative));
    policy = trusted ? await loadTrustedPolicyFromBase(root, commit, policyRelative, signal) : await loadPolicy(path.resolve(root, policyRelative));
  }
  if (config.output.mode !== policy.mode) throw new Error(`Configuration output mode ${config.output.mode} does not match trusted policy mode ${policy.mode}.`);
  return { config: validateConfig(config), policy: validatePolicy(policy), ...(panelPolicy ? { panelPolicy } : {}) };
}

/**
 * The context adapters a configuration names. `code-references` takes its pairs and exclusions from the loaded panel
 * policy, and its defaults (no pairs, the default exclusions) without one.
 */
export function contextAdapters(config: ReviewFnConfig, panelPolicy?: PanelPolicy): ContextAdapter[] {
  const adapters = new Map<string, ContextAdapter>();
  for (const item of config.context) {
    if (item.adapter === "repository-markdown") adapters.set(item.adapter, new RepositoryMarkdownContextAdapter());
    else if (item.adapter === CODE_REFERENCES_ADAPTER_ID) adapters.set(item.adapter, new CodeReferencesContextAdapter(panelPolicy ? codeReferencesOptions(panelPolicy) : {}));
    else if (item.adapter === "composio-linear") adapters.set(item.adapter, new ComposioLinearContextAdapter());
  }
  return [...adapters.values()];
}

/** Exit codes shared by advisory and gated panel reviews. */
export const PANEL_EXIT_CODES = Object.freeze({
  /** The run completed and its coverage is complete. */
  complete: 0,
  /** Any error not listed below. */
  error: 1,
  /** The run completed with incomplete coverage, or a stage's quorum was not met. */
  incomplete: 2,
  /** Preflight failed: configuration, panel policy, harness resolution or a component's preflight. */
  preflight: 3,
  /** The run was canceled. */
  canceled: 4,
  rejected: 5,
});

/**
 * Supported harness adapters, by the `harness.adapter` a slot names: the package that provides it and the adapter class
 * it exports. The built-in adapters are loaded only for slots that use them.
 */
export const PANEL_HARNESS_PACKAGES: Readonly<Record<string, { packageName: string; exportName: string }>> = Object.freeze({
  codex: Object.freeze({ packageName: "../harness-codex/index.js", exportName: "CodexHarnessAdapter" }),
  "claude-code": Object.freeze({ packageName: "../harness-claude-code/index.js", exportName: "ClaudeCodeHarnessAdapter" }),
  cli: Object.freeze({ packageName: "../harness-cli/index.js", exportName: "CliHarnessAdapter" }),
});

const panelHarnessModules = new Map<string, () => Promise<unknown>>([
  ["../harness-codex/index.js", () => import("../harness-codex/index.js")],
  ["../harness-claude-code/index.js", () => import("../harness-claude-code/index.js")],
  ["../harness-cli/index.js", () => import("../harness-cli/index.js")],
]);

/** Loads one of the fixed built-in adapters. */
export type HarnessModuleImporter = (packageName: string) => Promise<unknown>;

/** Options every harness adapter class receives from the CLI. */
export interface PanelHarnessConstructorOptions {
  /** The configured executable, for the adapter the run configuration names; the adapter's default otherwise. */
  executable?: string;
  environment?: NodeJS.ProcessEnv;
  /** The repository under review. An absolute executable inside its checkout is refused. */
  repositoryRoot?: string;
}

export interface ResolvedPanelHarnesses {
  harnesses: PanelHarnessAdapter[];
  /** The adapter contract version of each adapter other than the configured one, read before any preflight. */
  contractVersions: Record<string, string>;
}

function moduleNotFound(error: unknown, packageName: string): boolean {
  const failure = error as { code?: unknown; message?: unknown } | undefined;
  // A missing dependency of an installed adapter is a broken install, not a missing adapter.
  return (failure?.code === "ERR_MODULE_NOT_FOUND" || failure?.code === "MODULE_NOT_FOUND") && typeof failure.message === "string" && failure.message.includes(`'${packageName}'`);
}

/**
 * Load and construct one adapter for each harness the panel's review slots name, through the fixed package table.
 * Fails with `REVIEWFN_HARNESS_NOT_INSTALLED` when an adapter's package is not installed, `REVIEWFN_HARNESS_UNSUPPORTED`
 * for an adapter the table does not name, and `REVIEWFN_HARNESS_LOAD_FAILED` for a package that does not provide a
 * usable adapter. Verifier slots are not run by this release, so their adapters are not loaded.
 */
export async function resolvePanelHarnesses(policy: PanelPolicy, config: ReviewFnConfig, importModule: HarnessModuleImporter = async specifier => panelHarnessModules.get(specifier)!(), environment: NodeJS.ProcessEnv = process.env, repositoryRoot?: string): Promise<ResolvedPanelHarnesses> {
  const bySlot = new Map<string, string[]>();
  for (const slot of policy.slots) if (slot.stage !== "verifier") bySlot.set(slot.harness.adapter, [...(bySlot.get(slot.harness.adapter) ?? []), slot.id]);
  const harnesses: PanelHarnessAdapter[] = [];
  const contractVersions: Record<string, string> = {};
  for (const [adapter, slots] of bySlot) {
    const entry = Object.hasOwn(PANEL_HARNESS_PACKAGES, adapter) ? PANEL_HARNESS_PACKAGES[adapter] : undefined;
    if (!entry) throw new ReviewFnError("REVIEWFN_HARNESS_UNSUPPORTED", `Slot(s) ${slots.join(", ")} name harness adapter ${JSON.stringify(adapter)}, which Devroll does not support. Supported adapters: ${Object.keys(PANEL_HARNESS_PACKAGES).join(", ")}.`, { adapter, slots });
    let loaded: unknown;
    try { loaded = await importModule(entry.packageName); }
    catch (error) {
      if (moduleNotFound(error, entry.packageName)) throw new ReviewFnError("REVIEWFN_HARNESS_NOT_INSTALLED", `Slot(s) ${slots.join(", ")} use the ${adapter} harness, but ${entry.packageName} is missing. Reinstall @devroll/review.`, { adapter, packageName: entry.packageName, slots });
      throw new ReviewFnError("REVIEWFN_HARNESS_LOAD_FAILED", `${entry.packageName} could not be loaded: ${error instanceof Error ? error.message : String(error)}`, { adapter, packageName: entry.packageName });
    }
    const constructor = (loaded as Record<string, unknown> | undefined)?.[entry.exportName];
    if (typeof constructor !== "function") throw new ReviewFnError("REVIEWFN_HARNESS_LOAD_FAILED", `${entry.packageName} does not export the adapter class ${entry.exportName}.`, { adapter, packageName: entry.packageName });
    const options: PanelHarnessConstructorOptions = { environment, ...(repositoryRoot === undefined ? {} : { repositoryRoot }), ...(adapter === config.harness.adapter && config.harness.executable ? { executable: config.harness.executable } : {}) };
    const harness = new (constructor as new (options: PanelHarnessConstructorOptions) => PanelHarnessAdapter)(options);
    if (harness?.capabilities?.id !== adapter) throw new ReviewFnError("REVIEWFN_HARNESS_LOAD_FAILED", `${entry.packageName} provides harness ${String(harness?.capabilities?.id)}, not ${adapter}.`, { adapter, packageName: entry.packageName });
    // Read now: adapters such as Codex overwrite capabilities.version with the executable's version during preflight.
    if (adapter !== config.harness.adapter && typeof harness.capabilities.version === "string") contractVersions[adapter] = harness.capabilities.version;
    harnesses.push(harness);
  }
  return { harnesses, contractVersions };
}

/** Injection points for the panel command; the CLI uses the defaults. */
export interface PanelCommandDependencies {
  /** Loads harness packages named by `PANEL_HARNESS_PACKAGES`. */
  importHarnessModule?: HarnessModuleImporter;
  /** The trusted test execution; Docker-isolated execution by default. */
  execution?: (artifacts: ArtifactStore) => ExecutionAdapter;
  /** Aborting it cancels the run (exit 4). */
  signal?: AbortSignal;
  environment?: NodeJS.ProcessEnv;
  checkConfiguration?: ReviewConfigurationCheck;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Removes the run's private snapshot directory; a retried recursive `rm` by default. */
  removeSnapshot?: (directory: string) => Promise<void>;
  /** Clones the private snapshot; `createReviewSnapshot` by default. */
  createSnapshot?: typeof createReviewSnapshot;
  /** The store that checks, writes and expires the panel report copies; the panel `FileArtifactStore` by default. */
  reportCopiesStore?: (locations: Pick<PanelOutputLocations, "artifactsDirectory" | "outputDirectory">) => FileArtifactStore;
}

/** The single JSON error line every command writes to stderr. */
export function errorPayload(error: unknown): Record<string, unknown> {
  return error instanceof ReviewFnError ? { error: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } : { error: "REVIEWFN_UNEXPECTED", message: error instanceof Error ? error.message : String(error) };
}

interface PanelInvocation {
  root: string;
  base: string;
  head: string;
  since?: string;
  issue?: string;
  pullRequest?: number;
  json: boolean;
  gate: boolean;
}

/** Every panel flag that takes a value; given bare or empty (`--output=`), it is an invalid argument (exit 1). */
const PANEL_VALUE_FLAGS = ["base", "head", "since", "issue", "pull-request", "panel", "output", "root", "config", "policy", "target-branch"] as const;

function requireValues(flags: Flags, names: readonly string[]): void {
  for (const name of names) if (flags.get(name) === true || flags.get(name) === "") throw new Error(`--${name} requires a value.`);
}

function panelInvocation(flags: Flags, environment: NodeJS.ProcessEnv): PanelInvocation {
  requireValues(flags, PANEL_VALUE_FLAGS);
  const root = path.resolve(optional(flags, "root") ?? process.cwd());
  const pullRequest = parsePullRequest(optional(flags, "pull-request") ?? environment.GITHUB_EVENT_PULL_REQUEST_NUMBER);
  return {
    root, base: required(flags, "base"), head: required(flags, "head"), since: optional(flags, "since"), issue: optional(flags, "issue"),
    pullRequest, json: flags.has("json"), gate: flags.has("gate"),
  };
}

async function readArtifactJson(store: ArtifactStore, id: string): Promise<unknown> {
  const bytes = await store.get(id);
  if (!bytes) throw new ReviewFnError("REVIEWFN_ARTIFACT_UNSAFE", `Artifact ${id} is missing.`);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}

/** Where a finished panel run saves its outputs, and the retention of the report copies. */
export interface PanelOutputLocations {
  /** The run's private artifact store, imported into `artifactsDirectory`. */
  ownedArtifacts: string;
  artifactsDirectory: string;
  outputDirectory: string;
  /** Retention of `panel-report.json` and `panel-report.md`, as of the stored report: the smaller of config and policy `reportDays`. */
  reportDays: number;
}

export interface SavedPanelRun {
  /** Undefined when the invocation was canceled before the report copies were written: nothing was written to the output directory. */
  reportPath?: string;
  rendered?: string;
  exitCode: number;
  /** The error that sets a nonzero exit code other than incomplete coverage, if any. */
  error?: unknown;
}

/**
 * Save a finished panel run: expire old artifacts and report copies, import the run's evidence into the artifact store,
 * then write `panel-report.json` and `panel-report.md` as a pair under report-copy retention. Cancellation is checked
 * once, after cleanup and before saving begins; nothing of the run is saved before that point. A cancellation before it,
 * or a failure while canceled before it, saves nothing and exits 4. Once saving begins it is not interrupted: the
 * saved report decides the exit code, and any failure exits 1 (4 only when the report records the cancellation), so an
 * exit 4 never leaves an uncanceled report of the run. `store` is a test seam.
 */
export async function savePanelRun(report: PanelReport, quorumMet: boolean, locations: PanelOutputLocations, signal?: AbortSignal, store: FileArtifactStore = new FileArtifactStore(locations.artifactsDirectory, locations.outputDirectory, PANEL_REPORT_COPY_NAMES)): Promise<SavedPanelRun> {
  const recordsCancellation = panelReportCanceled(report);
  let saving = false;
  try {
    const cleanup = await store.deleteExpired();
    const rendered = renderPanelMarkdownReport(report);
    if (signal?.aborted && !recordsCancellation) return { exitCode: PANEL_EXIT_CODES.canceled, error: new ReviewFnError("REVIEWFN_CANCELED", "The panel run was canceled before its report was saved; nothing of the run was saved.", { runId: report.runId }) };
    saving = true;
    // Merge retained artifacts without shortening expiration for prior references.
    await store.importFrom(locations.ownedArtifacts);
    await safeDirectory(locations.outputDirectory);
    await store.writeReportCopies(`${JSON.stringify(report, null, 2)}\n`, rendered, locations.reportDays);
    const reportPath = path.join(locations.outputDirectory, PANEL_REPORT_COPY_NAMES.json);
    if (recordsCancellation) return { reportPath, rendered, exitCode: PANEL_EXIT_CODES.canceled, error: new ReviewFnError("REVIEWFN_CANCELED", "The panel run was canceled; the saved report records the cancellation.", { runId: report.runId }) };
    if (cleanup.errors.length) return { reportPath, rendered, exitCode: PANEL_EXIT_CODES.error, error: new ReviewFnError("REVIEWFN_RETENTION_CLEANUP_FAILED", "Panel outputs were saved, but retention cleanup failed; inspect the artifact store and retry cleanup.", { errors: cleanup.errors }) };
    return { reportPath, rendered, exitCode: report.coverage !== "complete" || !quorumMet ? PANEL_EXIT_CODES.incomplete : PANEL_EXIT_CODES.complete };
  } catch (error) {
    // Before saving begins, a failure of a canceled run exits 4; once it has begun, only a report that records the
    // cancellation does.
    if (recordsCancellation || (!saving && signal?.aborted)) return { exitCode: PANEL_EXIT_CODES.canceled, error: new ReviewFnError("REVIEWFN_CANCELED", saving ? "The panel run was canceled, and saving its report, which records the cancellation, failed." : "The panel run was canceled before its report was saved; nothing of the run was saved.", { runId: report.runId, cause: errorPayload(error) }) };
    return { exitCode: PANEL_EXIT_CODES.error, error };
  }
}

/**
 * `devroll review panel`: run the panel over base..head and write `panel-report.json` and `panel-report.md` to the output
 * directory, with the run's retained evidence. Returns an exit code from `PANEL_EXIT_CODES`. Any
 * failure while the signal is aborted, before the report copies are written, exits 4.
 */
export async function runPanelCommand(flags: Flags, dependencies: PanelCommandDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout ?? (text => void process.stdout.write(text));
  const stderr = dependencies.stderr ?? (text => void process.stderr.write(text));
  const environment = dependencies.environment ?? process.env;
  const signal = dependencies.signal;
  const fail = (code: number, error: unknown): number => { stderr(`${JSON.stringify(errorPayload(error))}\n`); return code; };
  const canceled = (error: unknown, stage: string): number => fail(PANEL_EXIT_CODES.canceled, error instanceof ReviewFnError && error.code === "REVIEWFN_CANCELED" ? error : new ReviewFnError("REVIEWFN_CANCELED", `The panel run was canceled ${stage}.`, { cause: errorPayload(error) }));
  let invocation: PanelInvocation;
  try { invocation = panelInvocation(flags, environment); }
  catch (error) { return fail(PANEL_EXIT_CODES.error, error); }
  let owned: string | undefined;
  // The saved report's stdout line, printed only after the private snapshot is removed and the exit code is final.
  let savedOutput: {
    saved: SavedPanelRun; report: PanelReport; live?: LiveReview; secrets: string[]; testSecrets: string[];
    frozen: FrozenReview; config: ReviewFnConfig; artifacts: FileArtifactStore; verifiedAnchors: CodeAnchor[];
  } | undefined;
  const notice = reviewDirectoryNotice(stderr);
  const code = await (async (): Promise<number> => { try {
    let frozen: FrozenReview;
    let coordinator: PanelCoordinator;
    let request: Parameters<PanelCoordinator["run"]>[0];
    let reportDays: number;
    let setup: { config: ReviewFnConfig; policy: ReviewPolicy; panelPolicy: PanelPolicy; harnesses: PanelHarnessAdapter[]; contractVersions: Record<string, string>; reportStore: FileArtifactStore; locations: Pick<PanelOutputLocations, "artifactsDirectory" | "outputDirectory"> };
    // Preflight (exit 3): configuration, panel policy, harness resolution, refs that must name commits, and an output
    // directory whose lock is still held (such as one a killed run left behind).
    try {
      if (environment.GITHUB_TOKEN) throw new ReviewFnError("REVIEWFN_PREFLIGHT_FAILED", "Review execution must not receive GITHUB_TOKEN; use the separate publish command in a credentialed job.");
      const { root } = invocation;
      frozen = await freezeReview(root, { ...invocation, targetBranch: optional(flags, "target-branch") }, environment, signal);
      const trusted = trustedFromBase(flags, environment);
      const working = await resolveReviewDirectory(root, undefined, signal);
      const base = trusted ? await resolveReviewDirectory(root, frozen.base, signal) : undefined;
      const head = !trusted || frozen.head === frozen.base ? base : await resolveReviewDirectory(root, frozen.head, signal);
      notice(working);
      if (base) notice(base);
      const panel = { root, base: frozen.base, head: frozen.head, trustedFromBase: trusted,
        path: optional(flags, "panel"), signal, directories: { working, base, head }, onDirectory: notice };
      const { config, policy, panelPolicy: checkedPanel } = await loadRunConfiguration(root, frozen.base, flags, environment, base ?? working, signal, dependencies.checkConfiguration, panel);
      reportDays = effectiveRetention(config, policy).reportDays;
      const panelPolicy = checkedPanel ?? (await loadPanelPolicy(panel)).policy;
      if (invocation.gate && (panelPolicy.gates?.length || panelPolicy.slots.some(slot => slot.stage === "verifier"))) {
        throw new ReviewFnError("REVIEWFN_PREFLIGHT_FAILED", "Gated panel reviews cannot run configured gates or verifier slots in this release.");
      }
      const { harnesses, contractVersions } = await resolvePanelHarnesses(panelPolicy, config, dependencies.importHarnessModule, environment, invocation.root);
      const locations = { artifactsDirectory: path.resolve(root, working, "artifacts"), outputDirectory: path.resolve(root, optional(flags, "output") ?? `${working}/output`) };
      const reportStore = dependencies.reportCopiesStore?.(locations) ?? new FileArtifactStore(locations.artifactsDirectory, locations.outputDirectory, PANEL_REPORT_COPY_NAMES);
      await reportStore.checkReportCopiesLock(signal);
      setup = { config, policy, panelPolicy, harnesses, contractVersions, locations, reportStore };
    } catch (error) {
      if (signal?.aborted) return canceled(error, "during preflight");
      return fail(PANEL_EXIT_CODES.preflight, error);
    }
    // Setup I/O (exit 1): the private snapshot and the run's artifact store.
    let ownedStore: FileArtifactStore;
    let ownedArtifacts: string;
    let sourceControl: GitSourceControlAdapter;
    try {
      const { config, policy, panelPolicy, harnesses, contractVersions } = setup;
      owned = await mkdtemp(path.join(tmpdir(), "reviewfn-panel-cli-"));
      ownedArtifacts = path.join(owned, "artifacts");
      ownedStore = new FileArtifactStore(ownedArtifacts);
      const snapshot = await (dependencies.createSnapshot ?? createReviewSnapshot)(invocation.root, owned, frozen.base, frozen.head, frozen.targetBranch, environment, frozen);
      await mkdir(ownedArtifacts, { recursive: true, mode: 0o700 });
      sourceControl = new GitSourceControlAdapter({ targetBranch: frozen.targetBranch });
      coordinator = new PanelCoordinator({
        sourceControl,
        contexts: contextAdapters(config, panelPolicy),
        harnesses,
        harnessContractVersions: contractVersions,
        execution: dependencies.execution?.(ownedStore) ?? new LocalIsolatedExecutionAdapter(ownedStore),
        artifacts: ownedStore,
        environment,
        gate: invocation.gate,
        onCleanupWarning: text => stderr(`${text}\n`),
      });
      request = { root: snapshot.root, base: frozen.base, head: frozen.head, pullRequest: invocation.pullRequest, config, policy, issue: invocation.issue, panelPolicy, signal, since: frozen.since };
    } catch (error) {
      if (signal?.aborted) return canceled(error, "while the run was set up");
      return fail(PANEL_EXIT_CODES.error, error);
    }
    let report: PanelReport;
    let quorumMet: boolean;
    let live: LiveReview | undefined;
    try {
      const result = await coordinator.run(request);
      report = result.report;
      quorumMet = result.quorum.every(item => item.met);
      live = { kind: "panel", ...result, validation: result.live.originalValidation, expectedRepository: frozen.repository, expectedBase: frozen.base,
        expectedHead: frozen.head, expectedSince: frozen.since, expectedPullRequest: invocation.pullRequest, canceled: panelReportCanceled(report) };
    } catch (error) {
      // Canceled while the report was stored: the superseding report records the cancellation; keep it as the output.
      const artifact = error instanceof ReviewFnError && error.code === "REVIEWFN_CANCELED" ? (error.details as { reportArtifact?: unknown } | undefined)?.reportArtifact : undefined;
      if (typeof artifact === "string") {
        report = await readArtifactJson(ownedStore, artifact) as PanelReport;
        quorumMet = false;
      } else if (signal?.aborted || (error instanceof ReviewFnError && error.code === "REVIEWFN_CANCELED")) return canceled(error, "while the panel ran");
      else if (error instanceof ReviewFnError && error.code === "REVIEWFN_PREFLIGHT_FAILED") return fail(PANEL_EXIT_CODES.preflight, error);
      else return fail(PANEL_EXIT_CODES.error, error);
    }
    const saved = await savePanelRun(report, quorumMet, { ownedArtifacts, ...setup.locations, reportDays }, signal, setup.reportStore);
    if (saved.reportPath !== undefined && saved.exitCode !== PANEL_EXIT_CODES.error) {
      const verifiedAnchors = invocation.json ? await collectVerifiedAnchors(live, sourceControl, request.root, signal) : [];
      const credentialEnvs = [setup.config.inference.credentialEnv, ...setup.panelPolicy.slots.map(slot => slot.inference.credentialEnv)];
      savedOutput = { saved, report, live, frozen, verifiedAnchors, config: setup.config, artifacts: setup.reportStore,
        secrets: harnessSecrets(credentialEnvs, environment), testSecrets: runSecrets(credentialEnvs, environment) };
    }
    return saved.error === undefined ? saved.exitCode : fail(saved.exitCode, saved.error);
  } catch (error) {
    // Only reading a stored canceled report reaches here; nothing was written to the output directory.
    if (signal?.aborted) return canceled(error, "while its report was read");
    return fail(PANEL_EXIT_CODES.error, error);
  } })();
  if (owned !== undefined) {
    try { await (dependencies.removeSnapshot ?? removeSnapshot)(owned); }
    catch (error) {
      const leftover = fail(PANEL_EXIT_CODES.error, new ReviewFnError("REVIEWFN_SNAPSHOT_CLEANUP_FAILED", `The panel run's private snapshot ${owned} was not removed; delete it: ${error instanceof Error ? error.message : String(error)}`, { snapshot: owned }));
      return code === PANEL_EXIT_CODES.complete || code === PANEL_EXIT_CODES.incomplete ? leftover : code;
    }
  }
  if (savedOutput === undefined) return code;
  const { saved, report, live, secrets, testSecrets, frozen, config, artifacts, verifiedAnchors } = savedOutput;
  let gate = !invocation.gate ? undefined : code === PANEL_EXIT_CODES.canceled
    ? { passed: false, reason: "canceled" as const }
    : live ? decideGate(live) : { passed: false, reason: "invalid" as const };
  if (gate && live?.kind === "panel" && (gateExit(gate) === 0 || gateExit(gate) === 5)) {
    try {
      if (!await verifyConfiguredTests(config.execution.tests, report.gateReceipts, frozen.head, artifacts, testSecrets)) {
        gate = { passed: false, reason: "incomplete" };
      } else if (live.requirementsArtifact) {
        const bytes = await artifacts.get(live.requirementsArtifact.artifactId);
        if (!bytes || sha256(bytes) !== live.requirementsArtifact.digest) gate = { passed: false, reason: "invalid" };
      }
    } catch (error) { return fail(PANEL_EXIT_CODES.error, error); }
  }
  if (gate?.passed && !(await reviewStillCurrent(frozen))) {
    return fail(PANEL_EXIT_CODES.error, new ReviewFnError("REVIEWFN_STALE_HEAD", "The review input changed before the gate finished."));
  }
  const exit = gate ? gateExit(gate) : code;
  if (exit === PANEL_EXIT_CODES.error) {
    const code = gate?.reason === "failed" && live?.live.cleanupConfirmed === false ? "REVIEWFN_HARNESS_FAILED" : "REVIEWFN_REPORT_INVALID";
    return fail(exit, new ReviewFnError(code, `Devroll did not authorize this run: ${gate?.reason}.`));
  }
  stdout(invocation.json ? `${JSON.stringify(commandResult(saved.reportPath!, report, gate, live, secrets, verifiedAnchors))}\n` : `${saved.rendered}\n`);
  return exit;
}

/**
 * Check a stored report for publication and render it. A 0.1 report must be completed and match `--profile`. A panel
 * report must be structurally valid and not canceled, and publishes only under the `panel` profile, so it maintains
 * one summary comment and one neutral `Devroll review / panel` check.
 */
export function publication(value: unknown, flags: Flags, environment: NodeJS.ProcessEnv = process.env): { report: ReviewReport | PanelReport; rendered: string; profile: string } {
  if (isPanelReport(value)) {
    const issues = panelStructureIssues("panelReport", value);
    if (issues.length) throw new Error(`Artifact is not a valid panel report: ${issues.slice(0, 5).map(issue => `${issue.path || "/"} ${issue.message}`).join("; ")}`);
    const profile = optional(flags, "profile") ?? "panel";
    if (profile !== "panel") throw new Error("A panel report publishes only under the panel profile.");
    if (panelReportCanceled(value)) throw new Error("The panel run was canceled; a canceled panel report is never published.");
    const report = displayStoredReport(value, runSecrets([], environment));
    return { report, rendered: renderPanelMarkdownReport(report), profile };
  }
  const report = displayStoredReport(value as ReviewReport, runSecrets([], environment));
  if (report.execution !== "completed" || report.configuration.profile !== required(flags, "profile")) throw new Error("Artifact does not match trusted publication identity or is not completed.");
  return { report, rendered: renderMarkdownReport(report), profile: report.configuration.profile };
}

/**
 * Re-render a stored report, with the commands of its test receipts in display form. With `--panel`, require a
 * structurally valid panel report.
 */
export async function renderStoredReport(flags: Flags, root: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  return (await readStoredReport(flags, root, undefined, environment)).rendered;
}

export async function readStoredReport(flags: Flags, root: string, notice: (directory: ReviewDirectory) => void = () => {}, environment: NodeJS.ProcessEnv = process.env): Promise<{ report: ReviewReport | PanelReport; rendered: string }> {
  requireValues(flags, ["input", "root"]);
  const panelValue = flags.get("panel");
  if (typeof panelValue === "string") throw new Error(`--panel takes no value; use --input ${panelValue} to choose the report.`);
  const panel = flags.has("panel");
  const explicit = optional(flags, "input");
  let input: string;
  if (explicit !== undefined) {
    input = path.resolve(root, explicit);
    if (path.relative(root, input).startsWith(`${LEGACY_REVIEW_DIRECTORY}${path.sep}`)) notice(LEGACY_REVIEW_DIRECTORY);
  } else {
    const selected = await resolveReviewDirectory(root);
    const filename = panel ? "panel-report.json" : "report.json";
    const preferred = path.resolve(root, selected, "output", filename);
    const other = selected === REVIEW_DIRECTORY ? LEGACY_REVIEW_DIRECTORY : REVIEW_DIRECTORY;
    if (await reviewPathExists(preferred)) {
      input = preferred;
      notice(selected);
    } else {
      const fallback = path.resolve(root, other, "output", filename);
      const exists = await reviewPathExists(fallback);
      input = exists ? fallback : preferred;
      notice(exists ? other : selected);
    }
  }
  const value: unknown = JSON.parse((await safeRead(input)).toString("utf8"));
  const kind = typeof value === "object" && value !== null ? (value as { kind?: unknown }).kind : undefined;
  if (!panel) {
    if (kind === "reviewfn-panel") throw new ReviewFnError("REVIEWFN_REPORT_INVALID", `${path.relative(root, input)} is a panel report; use devroll review report --panel.`);
    const report = displayStoredReport(value as ReviewReport, runSecrets([], environment));
    return { report, rendered: renderMarkdownReport(report) };
  }
  const issues = panelStructureIssues("panelReport", value);
  if (issues.length) throw new ReviewFnError("REVIEWFN_REPORT_INVALID", `${path.relative(root, input)} is not a valid panel report: ${issues.slice(0, 5).map(issue => `${issue.path || "/"} ${issue.message}`).join("; ")}`, { issues });
  const report = displayStoredReport(value as PanelReport, runSecrets([], environment));
  return { report, rendered: renderPanelMarkdownReport(report) };
}
