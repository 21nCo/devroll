import { toDevrollVerdict, type DevrollVerdict } from "../diffpanel.js";
import { githubRepositoryIdentity } from "../github/git.js";
import type { CodeAnchor, ReviewReport, SourceControlAdapter } from "../core/types.js";
import type { PanelReport } from "../core/panel/types.js";
import { hasLiveEvidence, type GateDecision, type LiveReview } from "../gate.js";

export interface ReviewCommandResult {
  report: string;
  runId: string;
  coverage: "complete" | "incomplete";
  verdict: "ready" | "changes_requested" | "needs_verification" | null;
  gate?: GateDecision;
  diffpanel?: DevrollVerdict;
}

export async function collectVerifiedAnchors(
  live: LiveReview | undefined, source: Pick<SourceControlAdapter, "verifyAnchor">, root: string, signal?: AbortSignal,
): Promise<CodeAnchor[]> {
  if (!live || !live.validation.valid || live.canceled || !hasLiveEvidence(live)) return [];
  const findings = live.kind === "panel" ? live.report.findings.filter(finding => finding.disposition === "reported") : live.report.findings;
  const anchors: CodeAnchor[] = [];
  for (const { anchor } of findings.slice(0, 20)) {
    if (signal?.aborted) break;
    if (anchor?.commit === live.expectedHead && await source.verifyAnchor(root, anchor).catch(() => false)) {
      anchors.push({ ...anchor });
    }
  }
  return anchors;
}

export function commandResult(reportPath: string, report: ReviewReport | PanelReport, gate?: GateDecision, live?: LiveReview, secrets: readonly string[] = [], verifiedAnchors: readonly CodeAnchor[] = []): ReviewCommandResult {
  const result: ReviewCommandResult = { report: reportPath, runId: report.runId, coverage: report.coverage, verdict: report.verdict ?? null, gate };
  if (!live || !hasLiveEvidence(live) || live.canceled || !live.live.cleanupConfirmed || !live.validation.valid
    || (gate && ["failed", "invalid", "stale", "canceled"].includes(gate.reason))
    || (gate?.passed === false && report.coverage === "complete" && report.verdict === "ready")
    || report.change.repositoryId !== live.expectedRepository || report.change.baseCommit !== live.expectedBase
    || report.change.pullRequest !== live.expectedPullRequest) return result;

  const id = githubRepositoryIdentity(live.expectedRepository);
  const common = {
    status: "completed" as const, validation: live.validation, expectedHead: live.expectedHead,
    expectedRunId: live.live.runId, repository: id === undefined ? undefined : { kind: "github" as const, id }, verifiedAnchors, secrets,
  };
  const diffpanel = toDevrollVerdict(live.kind === "single"
    ? { ...common, kind: "single", report: live.report }
    : { ...common, kind: "panel", report: live.report });
  return diffpanel === undefined ? result : { ...result, diffpanel };
}
