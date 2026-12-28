#!/usr/bin/env node
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { createAttemptId, safeRead, FileArtifactStore, ReviewCoordinator, ReviewFnError, harnessSecrets, runSecrets, displayStoredReport, isCommitId, verifyConfiguredTests, renderMarkdownReport, type ReviewReport } from "../core/index.js";
import { resolveReviewDirectory } from "../core/review-directory.js";
import { decideGate, gateExit, type LiveReview } from "../gate.js";
import { githubRepositoryIdentity, GitHubAdvisoryPublisher, GitHubApi, GitSourceControlAdapter } from "../github/index.js";
import type { ReviewConfigurationCheck } from "../core/panel/policy.js";
import { evaluate, type EvaluationCase, type EvaluationOutcome } from "../testing/index.js";

import { initializeConfiguration, initializePanelPolicy } from "./config.js";
import { expectedCliMismatch } from "./expected-cli.js";
import { LocalIsolatedExecutionAdapter } from "./execution.js";
import { optional, parseArguments, parsePullRequest, required, type Flags } from "./arguments.js";
import { contextAdapters, errorPayload, loadRunConfiguration, publication, readStoredReport, reviewDirectoryNotice, runPanelCommand, trustedFromBase } from "./panel.js";
import { collectVerifiedAnchors, commandResult } from "./result.js";
import { createReviewSnapshot, freezeReview, removeSnapshot, reviewStillCurrent } from "./snapshot.js";

export interface ReviewCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
  checkConfiguration?: ReviewConfigurationCheck;
}

const json = (value: unknown) => `${JSON.stringify(value)}\n`;

async function runSingle(root: string, command: "review" | "preflight", flags: Flags, environment: NodeJS.ProcessEnv, stdout: (text: string) => void, stderr: (text: string) => void, signal: AbortSignal, checkConfiguration?: ReviewConfigurationCheck): Promise<number> {
  const base = required(flags, "base");
  const head = required(flags, "head");
  const pullRequest = parsePullRequest(optional(flags, "pull-request") ?? environment.GITHUB_EVENT_PULL_REQUEST_NUMBER);
  const gated = flags.has("gate");
  if (environment.GITHUB_TOKEN) throw new ReviewFnError("REVIEWFN_PREFLIGHT_FAILED", "Review execution must not receive GITHUB_TOKEN. Use the separate publish command in a credentialed job.");
  const checkCancellation = () => {
    if (signal.aborted) throw new ReviewFnError("REVIEWFN_CANCELED", "The review was canceled before finalization.");
  };
  let owned: string | undefined;
  try {
    checkCancellation();
    const frozen = await freezeReview(root, { base, head, targetBranch: optional(flags, "target-branch") }, environment, signal);
    const working = await resolveReviewDirectory(root, undefined, signal);
    const directory = !trustedFromBase(flags, environment) ? working : await resolveReviewDirectory(root, frozen.base, signal);
    const notice = reviewDirectoryNotice(stderr);
    if (command === "review" && !optional(flags, "output")) notice(working);
    notice(directory);
    const { config, policy } = await loadRunConfiguration(root, frozen.base, flags, environment, directory, signal, checkConfiguration);
    checkCancellation();

    owned = await mkdtemp(path.join(tmpdir(), "reviewfn-run-"));
    const snapshot = await createReviewSnapshot(root, owned, frozen.base, frozen.head, frozen.targetBranch, environment, frozen);
    const artifacts = new FileArtifactStore(path.join(owned, "artifacts"));
    const sourceControl = new GitSourceControlAdapter({ targetBranch: frozen.targetBranch });
    const { CodexHarnessAdapter } = await import("../harness-codex/index.js");
    const coordinator = new ReviewCoordinator({
      sourceControl, environment,
      contexts: contextAdapters(config),
      harness: new CodexHarnessAdapter({ executable: config.harness.executable, environment, repositoryRoot: root }),
      execution: new LocalIsolatedExecutionAdapter(artifacts),
      artifacts,
      publishers: [],
      gate: gated,
      onCleanupWarning: text => stderr(`${text}\n`),
    });
    const attemptId = createAttemptId();
    const request = { root: snapshot.root, base: frozen.base, head: frozen.head, pullRequest, config, policy, issue: optional(flags, "issue"), signal, attemptId };
    checkCancellation();
    let finalize: () => Promise<number>;
    if (command === "preflight") {
      const diagnostics = await coordinator.preflight(request);
      const ok = !diagnostics.some(item => item.level === "error");
      finalize = async () => { stdout(`${JSON.stringify({ ok, diagnostics }, null, 2)}\n`); return ok ? 0 : 1; };
    } else {
      const result = await coordinator.run(request);
      const canceled = result.report.execution === "canceled";
      if (!canceled) checkCancellation();
      const outputDirectory = path.resolve(root, optional(flags, "output") ?? `${working}/output`);
      const store = new FileArtifactStore(path.join(outputDirectory, "artifacts"), outputDirectory);
      await store.importFrom(path.join(owned, "artifacts"));
      const cleanup = await store.deleteExpired();
      await store.writeReportCopies(`${JSON.stringify(result.report, null, 2)}\n`, result.rendered, Math.min(config.retention.reportDays, policy.retention.reportDays));
      if (cleanup.errors.length) throw new ReviewFnError("REVIEWFN_RETENTION_CLEANUP_FAILED", "Review outputs were saved, but retention cleanup failed.", { errors: cleanup.errors });
      if (canceled) throw new ReviewFnError("REVIEWFN_CANCELED", "The review was canceled.");
      const live: LiveReview = { kind: "single", ...result, expectedRepository: frozen.repository, expectedBase: frozen.base,
        expectedHead: frozen.head, expectedPullRequest: pullRequest, expectedAttemptId: attemptId, canceled: false };
      const verifiedAnchors = flags.has("json") ? await collectVerifiedAnchors(live, sourceControl, snapshot.root, signal) : [];
      finalize = async () => {
        let gate = gated ? decideGate(live) : undefined;
        if (gate && (gateExit(gate) === 0 || gateExit(gate) === 5)
          && !await verifyConfiguredTests(config.execution.tests, result.report.tests, frozen.head, store,
            runSecrets([config.inference.credentialEnv], environment))) {
          gate = { passed: false, reason: "incomplete" };
        }
        const current = !gate?.passed || await reviewStillCurrent(frozen, signal);
        checkCancellation();
        if (!current) throw new ReviewFnError("REVIEWFN_STALE_HEAD", "The review input changed before the gate finished.");
        if (gate?.reason === "failed" && !result.live.cleanupConfirmed) {
          throw new ReviewFnError("REVIEWFN_HARNESS_FAILED", "Devroll could not confirm removal of a review container or termination of a review process.");
        }
        stdout(flags.has("json") ? json(commandResult(path.join(outputDirectory, "report.json"), result.report, gate, live,
          harnessSecrets([config.inference.credentialEnv], environment), verifiedAnchors)) : `${result.rendered}\n`);
        return gate ? gateExit(gate) : result.report.execution === "completed" ? 0 : 1;
      };
    }
    const directoryToRemove = owned;
    owned = undefined;
    try { await removeSnapshot(directoryToRemove); }
    catch (error) {
      throw new ReviewFnError("REVIEWFN_SNAPSHOT_CLEANUP_FAILED", "The review snapshot could not be removed.", { snapshot: directoryToRemove, cause: errorPayload(error) });
    }
    checkCancellation();
    return await finalize();
  } catch (error) {
    if (owned !== undefined) {
      try { await removeSnapshot(owned); }
      catch (cleanupError) { stderr(json(errorPayload(cleanupError))); }
    }
    if (signal.aborted || error instanceof ReviewFnError && error.code === "REVIEWFN_CANCELED") {
      stderr(json(errorPayload(error instanceof ReviewFnError && error.code === "REVIEWFN_CANCELED" ? error : new ReviewFnError("REVIEWFN_CANCELED", "The review was canceled during finalization."))));
      return gated ? 4 : 1;
    }
    throw error;
  }
}

async function run(argv: readonly string[], options: ReviewCliOptions): Promise<number> {
  const environment = { ...(options.env ?? process.env) };
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  const { command, flags } = parseArguments(argv);
  const root = path.resolve(options.cwd ?? process.cwd(), optional(flags, "root") ?? ".");
  if (command === "help" || flags.has("help")) { stdout(help(command)); return 0; }
  if (command === "version") { stdout(`${(createRequire(import.meta.url)("../../package.json") as { version: string }).version}\n`); return 0; }
  if (argv.length === 0) { stderr(help()); return 1; }
  if (command === "init") {
    const files = (flags.has("panel") ? [await initializePanelPolicy(root)] : await initializeConfiguration(root)).map(file => path.relative(root, file));
    stdout(flags.has("json") ? json({ ok: true, files }) : `${files.join("\n")}\n`);
    return 0;
  }
  if (command === "render") {
    const report = displayStoredReport(JSON.parse(await readFile(path.resolve(root, required(flags, "input")), "utf8")) as ReviewReport, runSecrets([], environment));
    stdout(flags.has("json") ? json({ report }) : renderMarkdownReport(report));
    return 0;
  }
  if (command === "report") {
    const { report, rendered } = await readStoredReport(flags, root, reviewDirectoryNotice(stderr), environment);
    stdout(flags.has("json") ? json({ report }) : rendered);
    return 0;
  }
  if (command === "publish") {
    const input = path.resolve(root, required(flags, "input"));
    const repository = required(flags, "repository").split("/");
    const pullRequest = parsePullRequest(required(flags, "pull-request"))!;
    const expectedHead = required(flags, "head");
    if (!isCommitId(expectedHead)) throw new Error("Publication requires a full commit ID for --head.");
    if (repository.length !== 2 || repository.some(part => !part) || !environment.GITHUB_TOKEN) throw new Error("Publication requires repository, PR number and GITHUB_TOKEN.");
    const value: unknown = JSON.parse((await safeRead(input)).toString("utf8"));
    const { report, rendered, profile } = publication(value, flags, environment);
    if (report.change.headCommit !== expectedHead || report.change.pullRequest !== pullRequest) throw new Error("Artifact does not match trusted publication identity or is not completed.");
    if (githubRepositoryIdentity(report.change.repositoryId) !== repository.join("/").toLowerCase()) throw new Error("Artifact repository does not match the trusted publication target.");
    const publisher = new GitHubAdvisoryPublisher({ api: new GitHubApi({ owner: repository[0], repository: repository[1], token: environment.GITHUB_TOKEN }), pullRequest, publisherLogin: optional(flags, "publisher-login") });
    const result = await publisher.publish({ report, rendered, expectedHead, profile });
    stdout(json(result));
    return result.status === "failed" || result.status === "stale" ? 1 : 0;
  }
  if (command === "evaluate") {
    const input = JSON.parse(await readFile(path.resolve(root, required(flags, "input")), "utf8")) as { cases: EvaluationCase[]; outcomes: EvaluationOutcome[] };
    stdout(`${JSON.stringify(evaluate(input.cases, input.outcomes), null, 2)}\n`);
    return 0;
  }
  if (command === "review" && !flags.has("base") && !flags.has("head") && !flags.has("gate")) {
    stderr(help());
    return 1;
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  const signal = options.signal ?? controller.signal;
  if (!options.signal) {
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
  }
  try {
    if (command === "panel") {
      flags.set("root", root);
      return await runPanelCommand(flags, { environment, stdout, stderr, signal, checkConfiguration: options.checkConfiguration });
    }
    return await runSingle(root, command === "preflight" ? "preflight" : "review", flags, environment, stdout, stderr, signal, options.checkConfiguration);
  } finally {
    if (!options.signal) {
      process.removeListener("SIGINT", abort);
      process.removeListener("SIGTERM", abort);
    }
  }
}

function help(command = "help"): string {
  const usage: Record<string, string> = {
    review: "--base REF --head REF [--pull-request N] [--issue ID] [--output DIR] [--gate] [--json]",
    init: "init [--panel] [--json]",
    preflight: "preflight --base REF --head REF [--trusted-config-from-base]",
    panel: "panel --base REF --head REF [--since REF] [--panel FILE] [--output DIR] [--gate] [--json]",
    report: "report [--panel] [--input FILE] [--json]",
    render: "render --input FILE [--json]",
    evaluate: "evaluate --input FILE",
    publish: "publish --input FILE --repository OWNER/REPO --pull-request N --head SHA [--profile NAME]",
    version: "--version",
  };
  const commands = command === "help" ? Object.values(usage) : [usage[command]];
  return `Devroll review\n\nUsage:\n${commands.map(line => `  devroll review ${line}`).join("\n")}\n\nUse --root PATH to select a workspace. Initialize with devroll review init, then provide Docker and the pinned test image.\nThe panel template pins Codex CLI 0.154.0 and defaults to API-key auth. Configure action-proxy auth for PR review.\nReview is advisory by default. Use --gate to require a live, validated result.\n`;
}

export async function runReviewCli(argv: readonly string[], options: ReviewCliOptions = {}): Promise<number> {
  try { return await run(argv, options); }
  catch (error) {
    (options.stderr ?? ((text: string) => { process.stderr.write(text); }))(JSON.stringify(errorPayload(error), null, 2) + "\n");
    return 1;
  }
}

async function isEntryPoint(): Promise<boolean> {
  const entry = process.argv[1];
  if (!entry || process.execArgv.some(flag => /^(-e|-p|-pe|--eval|--print)(=|$)/.test(flag))) return false;
  return await realpath(entry).then(file => file === fileURLToPath(import.meta.url), () => false);
}

if (await isEntryPoint()) {
  const mismatch = expectedCliMismatch(createRequire(import.meta.url)("../../package.json") as { name: string; version: string });
  if (mismatch) {
    process.stderr.write("devroll review: " + mismatch + "\n");
    process.exitCode = 1;
  } else {
    process.exitCode = await runReviewCli(process.argv.slice(2));
  }
}
