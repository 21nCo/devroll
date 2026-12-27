import { digestJson } from "./core/canonical.js";
import { isCommitId } from "./core/change.js";
import { panelPolicyDigest } from "./core/panel/validate.js";
import { slotCollapseTargets } from "./core/panel/slot-identity.js";
import { panelReportCanceled } from "./core/panel/render.js";
import { isLivePanelEvidence, type PanelRunResult } from "./core/panel/coordinator.js";
import { isLiveReviewEvidence, type ReviewRunResult } from "./core/coordinator.js";

export type GateReason =
  | "ready" | "changes_requested" | "needs_verification" | "missing_verdict"
  | "incomplete" | "quorum" | "canceled" | "failed" | "invalid" | "stale";
export type GateExit = 0 | 1 | 2 | 3 | 4 | 5;

export interface GateDecision {
  passed: boolean;
  reason: GateReason;
}

interface ExpectedReview {
  expectedRepository: string;
  expectedBase: string;
  expectedHead: string;
  expectedPullRequest?: number;
  expectedSince?: string;
  canceled: boolean;
}

/** In-memory coordinator results only. Stored reports have none of the live evidence. */
export type LiveReview = ExpectedReview & (
  | ({ kind: "single"; expectedAttemptId: string } & Pick<ReviewRunResult, "report" | "validation" | "live">)
  | ({ kind: "panel" } & Pick<PanelRunResult, "report" | "validation" | "live" | "quorum" | "requirementsArtifact">)
);

const decision = (reason: GateReason): GateDecision => ({ passed: reason === "ready", reason });

export function decideGate(input: LiveReview): GateDecision {
  if (!input) return decision("invalid");
  const { report, validation, live } = input;
  if (input.canceled === true || (input.kind === "single" && input.report?.execution === "canceled")
    || (input.kind === "panel" && Array.isArray(input.report?.coverageReasons) && panelReportCanceled(input.report))) return decision("canceled");
  if (input.canceled !== false || !report || !live || !validation
    || (input.kind !== "single" && input.kind !== "panel")) return decision("invalid");
  if (input.kind === "single" && input.report.execution !== "completed") return decision("failed");
  if (!hasLiveEvidence(input)) return decision("invalid");
  if (!input.expectedRepository || input.expectedRepository === "local" || !isCommitId(input.expectedBase)
    || !isCommitId(input.expectedHead) || !live.runId || !report.change
    || report.change.repositoryId !== input.expectedRepository || report.runId !== live.runId
    || report.change.baseCommit !== input.expectedBase || report.change.headCommit !== input.expectedHead
    || report.change.pullRequest !== input.expectedPullRequest
    || (report.changeDetail?.since !== undefined && report.changeDetail.since !== input.expectedSince)
    || (input.kind === "single" && (!input.expectedAttemptId || input.report.attemptId !== input.expectedAttemptId))) return decision("stale");
  if (live.cleanupConfirmed !== true) return decision("failed");
  if (validation.valid !== true || report.verdict !== validation.verdict
    || (report.verdict !== undefined && !["ready", "changes_requested", "needs_verification"].includes(report.verdict))
    || !["complete", "incomplete"].includes(report.coverage)) return decision("invalid");
  if (live.configuredTestsVerified !== true || (input.expectedSince !== undefined && report.changeDetail?.since === undefined)) {
    return decision("incomplete");
  }
  if (input.kind === "panel") {
    const { panelPolicy } = input.live;
    if (!panelPolicy || !Array.isArray(input.report.slotRuns) || input.report.panelPolicyDigest !== panelPolicyDigest(panelPolicy)
      || panelPolicy.gates?.length || panelPolicy.slots.some(slot => slot.stage === "verifier")) return decision("invalid");
    if (!Array.isArray(input.quorum) || input.quorum.length !== 2) return decision("quorum");
    for (const stage of [1, 2] as const) {
      const records = input.quorum.filter(item => item?.stage === stage);
      if (records.length !== 1) return decision("quorum");
      const required = stage === 1 ? panelPolicy.quorum.stage1 : panelPolicy.quorum.stage2;
      const configured = panelPolicy.slots.filter(slot => slot.stage === stage);
      const completed = input.report.slotRuns.filter(run => run.terminal === "completed" && configured.some(slot => slot.id === run.slotId))
        .map(run => ({ ...run, stage }));
      const targets = slotCollapseTargets(completed);
      const record = records[0];
      if (!Number.isSafeInteger(required) || required < 0 || record.required !== required
        || !Number.isSafeInteger(record.completed) || record.completed < required || record.completed !== completed.length
        || new Set(completed.map(run => run.slotId)).size !== completed.length
        || completed.some(run => targets.get(run.slotId) !== run.slotId)
        || record.met !== true) return decision("quorum");
    }
    if (panelPolicy.incremental === "delta" && input.expectedSince !== undefined) return decision("incomplete");
    const requirements = input.report.requirementsReport;
    if (requirements?.execution === "completed") {
      const binding = input.requirementsArtifact;
      const slot = input.report.slotRuns.find(run => run.slotId === panelPolicy.requirementsSlot);
      if (!binding || binding.kind !== "requirements-artifact" || !binding.artifactId || !binding.digest
        || binding.panelRunId !== input.live.runId || binding.changeDigest !== digestJson(input.report.change)
        || !slot || binding.slotId !== slot.slotId || binding.slotOutputDigest !== slot.outputDigest) return decision("invalid");
    } else if (input.requirementsArtifact || report.verdict === "ready") return decision("invalid");
  }
  if (report.coverage === "incomplete") return decision("incomplete");
  return decision(report.verdict ?? "invalid");
}

export function hasLiveEvidence(input: LiveReview): boolean {
  return input.kind === "single"
    ? isLiveReviewEvidence(input.live, input.report, input.validation)
    : isLivePanelEvidence(input.live, input.report, input.validation, input.quorum, input.requirementsArtifact);
}

export function gateExit(result: GateDecision): GateExit {
  if (result.passed !== (result.reason === "ready")) return 1;
  switch (result.reason) {
    case "ready": return 0;
    case "incomplete": case "quorum": return 2;
    case "canceled": return 4;
    case "changes_requested": case "needs_verification": return 5;
    default: return 1;
  }
}
