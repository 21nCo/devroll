#!/usr/bin/env node
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { safeRead, FileArtifactStore, ReviewCoordinator, ReviewFnError, renderMarkdownReport, type ReviewFnConfig, type ReviewReport } from "../core/index.js";
import { githubRepositoryIdentity, GitHubAdvisoryPublisher, GitHubApi, GitSourceControlAdapter } from "../github/index.js";
import { CodexHarnessAdapter } from "../harness-codex/index.js";
import { evaluate, type EvaluationCase, type EvaluationOutcome } from "../testing/index.js";

import { initializeConfiguration, initializePanelPolicy } from "./config.js";
import { expectedCliMismatch } from "./expected-cli.js";
import { LocalIsolatedExecutionAdapter } from "./execution.js";
import { contextAdapters, createReviewSnapshot, loadRunConfiguration, optional, parseArguments, publication, renderStoredReport, required, runPanelCommand } from "./panel.js";

async function createCoordinator(root: string, config: ReviewFnConfig, environment: NodeJS.ProcessEnv, targetBranch?: string) {
  if (environment.GITHUB_TOKEN) throw new Error("Review execution must not receive GITHUB_TOKEN; use the separate publish command in a credentialed job.");
  const sourceControl = new GitSourceControlAdapter({ targetBranch });
  const artifacts = new FileArtifactStore(path.resolve(root, "../artifacts"));
  return new ReviewCoordinator({
    sourceControl,
    contexts: contextAdapters(config),
    harness: new CodexHarnessAdapter({ executable: config.harness.executable, environment }),
    execution: new LocalIsolatedExecutionAdapter(artifacts),
    artifacts,
    publishers: [],
  });
}

export interface ReviewCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
}

async function run(argv: readonly string[], options: ReviewCliOptions): Promise<number> {
  const environment = options.env ?? process.env;
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  const args = parseArguments([...argv]);
  if (argv.some(value => value === "--gate" || value.startsWith("--gate="))) {
    throw new ReviewFnError("REVIEWFN_GATE_NOT_AUTHORIZED", "Live Review gates are not available yet.");
  }
  const root = path.resolve(options.cwd ?? process.cwd(), optional(args.flags, "root") ?? ".");
  if (args.command === "--version") { stdout(`${(createRequire(import.meta.url)("../../package.json") as { version: string }).version}\n`); return 0; }
  if (!args.command || args.command === "help" || args.command === "--help" || args.flags.has("help")) { stdout(help()); return 0; }
  if (args.command === "init") {
    if (args.flags.has("json")) throw new Error("Review init JSON is not available yet.");
    if (args.positionals.length || [...args.flags.keys()].some(flag => flag !== "root" && flag !== "panel")
      || (args.flags.has("root") && !optional(args.flags, "root"))) {
      throw new Error("Usage: devroll review init [--root PATH] [--panel]");
    }
    if (typeof args.flags.get("panel") === "string") throw new Error("--panel takes no value.");
    const files = args.flags.has("panel") ? [await initializePanelPolicy(root)] : await initializeConfiguration(root);
    stdout(`${files.map((file) => path.relative(root, file)).join("\n")}\n`);
    return 0;
  }
  if (args.command === "render") {
    const input = path.resolve(root, required(args.flags, "input"));
    stdout(renderMarkdownReport(JSON.parse(await readFile(input, "utf8")) as ReviewReport));
    return 0;
  }
  if (args.command === "report") {
    stdout(await renderStoredReport(args.flags, root));
    return 0;
  }
  if (args.command === "panel") {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (!options.signal) {
      process.once("SIGINT", abort);
      process.once("SIGTERM", abort);
    }
    args.flags.set("root", root);
    try { return await runPanelCommand(args.flags, { environment, stdout, stderr, signal: options.signal ?? controller.signal }); }
    finally {
      process.removeListener("SIGINT", abort);
      process.removeListener("SIGTERM", abort);
    }
  }
  if (args.command === "publish") {
    const value: unknown = JSON.parse((await safeRead(path.resolve(root, required(args.flags, "input")))).toString("utf8"));
    const repository = required(args.flags, "repository").split("/");
    const pullRequest = Number(required(args.flags, "pull-request"));
    const expectedHead = required(args.flags, "head");
    if (repository.length !== 2 || !environment.GITHUB_TOKEN || !Number.isInteger(pullRequest) || pullRequest <= 0) throw new Error("Publication requires repository, PR number and GITHUB_TOKEN.");
    const { report, rendered, profile } = publication(value, args.flags);
    if (report.change.headCommit !== expectedHead || report.change.pullRequest !== pullRequest) throw new Error("Artifact does not match trusted publication identity or is not completed.");
    if (githubRepositoryIdentity(report.change.repositoryId) !== repository.join("/").toLowerCase()) throw new Error("Artifact repository does not match the trusted publication target.");
    const publisher = new GitHubAdvisoryPublisher({ api: new GitHubApi({ owner: repository[0], repository: repository[1], token: environment.GITHUB_TOKEN }), pullRequest, publisherLogin: optional(args.flags, "publisher-login") });
    const result = await publisher.publish({ report, rendered, expectedHead, profile });
    stdout(`${JSON.stringify(result)}\n`);
    return result.status === "failed" || result.status === "stale" ? 1 : 0;
  }
  if (args.command === "evaluate") {
    const input = JSON.parse(await readFile(path.resolve(root, required(args.flags, "input")), "utf8")) as { cases: EvaluationCase[]; outcomes: EvaluationOutcome[] };
    stdout(`${JSON.stringify(evaluate(input.cases, input.outcomes), null, 2)}\n`);
    return 0;
  }
  if (!["preflight", "review"].includes(args.command)) throw new Error(`Unknown command ${args.command}.`);
  const base = required(args.flags, "base");
  const head = required(args.flags, "head");
  const pullRequestText = optional(args.flags, "pull-request") ?? environment.GITHUB_EVENT_PULL_REQUEST_NUMBER;
  const pullRequest = pullRequestText === undefined ? undefined : Number(pullRequestText);
  if (pullRequestText !== undefined && (!Number.isInteger(pullRequest) || pullRequest! <= 0)) throw new Error("--pull-request must be a positive integer.");
  const { config, policy } = await loadRunConfiguration(root, base, args.flags, environment);
  const owned = await mkdtemp(path.join(tmpdir(), "reviewfn-run-"));
  try {
  const snapshot = await createReviewSnapshot(root, owned, base, head, optional(args.flags, "target-branch"), environment);
  const coordinator = await createCoordinator(snapshot.root, config, environment, snapshot.targetBranch);
  const request = { root: snapshot.root, base: snapshot.base, head: snapshot.head, pullRequest, config, policy, issue: optional(args.flags, "issue") };
  if (args.command === "preflight") {
    const diagnostics = await coordinator.preflight(request);
    stdout(`${JSON.stringify({ ok: !diagnostics.some((item) => item.level === "error"), diagnostics }, null, 2)}\n`);
    return diagnostics.some((item) => item.level === "error") ? 1 : 0;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (!options.signal) {
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
  }
  try {
    const result = await coordinator.run({ ...request, signal: options.signal ?? controller.signal });
    const outputDirectory = path.resolve(root, optional(args.flags, "output") ?? ".reviewfn/output");
    const store = new FileArtifactStore(path.join(outputDirectory, "artifacts"), outputDirectory);
    // Merge retained artifacts without shortening expiration for prior references.
    await store.importFrom(path.join(owned, "artifacts"));
    const cleanup = await store.deleteExpired();
    await store.writeReportCopies(`${JSON.stringify(result.report, null, 2)}\n`, result.rendered, Math.min(config.retention.reportDays, policy.retention.reportDays));
    stdout(`${result.rendered}\n`);
    if (cleanup.errors.length) {
      stderr(`${JSON.stringify({ error: "REVIEWFN_RETENTION_CLEANUP_FAILED", message: "Review outputs were saved, but retention cleanup failed; inspect the output store and retry cleanup.", details: cleanup.errors })}\n`);
      return 1;
    }
    return result.report.execution === "completed" ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
  } finally { await rm(owned, { recursive: true, force: true }); }
}

function help(): string {
  return `ReviewFn — evidence-backed pull request review\n\nUsage:\n  reviewfn --version\n  reviewfn init [--root PATH] [--panel]\n  reviewfn preflight --base REF --head REF [--issue ID] [--trusted-config-from-base]\n  reviewfn review --base REF --head REF [--pull-request N] [--issue ID] [--output DIR]\n  reviewfn publish --input report.json --repository OWNER/REPO --pull-request N --head SHA --profile NAME\n  reviewfn panel --base REF --head REF [--since SHA] [--issue ID] [--pull-request N] [--panel FILE] [--output DIR] [--trusted-config-from-base] [--json]\n  reviewfn report [--panel] [--input FILE]\n  reviewfn publish --input panel-report.json --repository OWNER/REPO --pull-request N --head SHA [--profile panel]\n  reviewfn render --input report.json\n  reviewfn evaluate --input evaluation.json\n\nReview is advisory by default. Configuration and policy are loaded from .reviewfn/, and the panel policy from .reviewfn/panel.json.\nreviewfn panel exits 0 (complete), 2 (incomplete coverage or quorum not met), 3 (preflight failed), 4 (canceled) or 1 (other error).\n`;
}

export async function runReviewCli(argv: readonly string[], options: ReviewCliOptions = {}): Promise<number> {
  try {
    return await run(argv, options);
  } catch (error) {
    const payload = error instanceof ReviewFnError ? { error: error.code, message: error.message, details: error.details } : { error: "REVIEWFN_UNEXPECTED", message: error instanceof Error ? error.message : String(error) };
    (options.stderr ?? ((text: string) => { process.stderr.write(text); }))(JSON.stringify(payload, null, 2) + "\n");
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
    process.stderr.write("reviewfn: " + mismatch + "\n");
    process.exitCode = 1;
  } else {
    process.exitCode = await runReviewCli(process.argv.slice(2));
  }
}
