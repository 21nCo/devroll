import { isCommitId } from "./core/change.js";
import { PANEL_CANCELED_REASON, type PanelFinding } from "./core/panel/types.js";
import { redactDisplayText } from "./core/redaction.js";
import type { CodeAnchor, Finding, PanelReport, ReviewReport, Verdict } from "./core/index.js";
import { githubRepositoryIdentity } from "./github/git.js";

export interface DevrollVerdict {
  schema: "devroll.verdict/1";
  repository: string;
  head: string;
  runId: string;
  createdAt: string;
  kind: "single" | "panel";
  coverage: "complete" | "incomplete";
  verdict: "ready" | "changes_requested" | "needs_verification" | null;
  findings: Array<{
    severity: "critical" | "high" | "medium" | "low" | "info";
    title: string;
    path?: string;
    line?: number;
  }>;
  omitted: number;
}

type FindingInput = Pick<Finding, "severity" | "title"> & { anchor?: Readonly<CodeAnchor> };

type ReportInput = Pick<ReviewReport, "runId" | "createdAt" | "coverage" | "verdict"> & {
  change: Pick<ReviewReport["change"], "repositoryId" | "headCommit">;
};

/** In-memory inputs bound to this invocation. Build these from the live coordinator and finalization results. */
export type DiffpanelVerdictInput = {
  status: "completed" | "canceled" | "failed";
  validation: { valid: boolean; verdict?: Verdict };
  expectedHead: string;
  expectedRunId: string;
  /** Independently resolved public identity. A local identity must be recorded by the run and shared with Diffpanel. */
  repository: { kind: "github" | "local"; id: string } | undefined;
  /** Exact copies of the finding anchors verified in the run's owned checkout. */
  verifiedAnchors: readonly Readonly<CodeAnchor>[];
  /** The same redaction inputs used by the live run. */
  secrets: readonly string[];
} & (
  | { kind: "single"; report: ReportInput & Pick<ReviewReport, "execution"> & { findings: readonly FindingInput[] } }
  | {
      kind: "panel";
      report: ReportInput & Pick<PanelReport, "kind" | "coverageReasons"> & {
        requirementsReport?: Pick<ReviewReport, "execution">;
        findings: readonly (FindingInput & Pick<PanelFinding, "disposition">)[];
      };
    }
);

const MAX_FINDINGS = 20;
const MAX_TITLE_POINTS = 240;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UNSAFE_TEXT = /[<>\p{Cc}\p{Cs}]|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/|\b(?:(?:https?|ftp|file|ssh|git|mailto|data|javascript):|www\.)\S|(?:^|[\s("'=])\/\/\S/i;
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

function repositoryIdentity(input: DiffpanelVerdictInput): string | undefined {
  const repository = input.repository;
  const recorded = input.report.change.repositoryId;
  if (!repository || typeof recorded !== "string" || UNSAFE_TEXT.test(recorded)) return undefined;
  if (repository.kind === "github") {
    const identity = githubRepositoryIdentity(recorded);
    if (identity === repository.id && identity?.split("/").every(part => part !== "." && part !== "..")) return identity;
  }
  if (repository.kind === "local" && repository.id === recorded && SAFE_ID.test(recorded)
    && !["local", "unknown"].includes(recorded.toLowerCase())) return recorded;
  return undefined;
}

function validTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10);
}

function displayTitle(value: string, secrets: readonly string[]): string {
  if (UNSAFE_TEXT.test(value) || URL_TEXT.test(value)) return "[REDACTED]";
  const text = redactDisplayText(value, secrets).trim();
  return [...text].slice(0, MAX_TITLE_POINTS).join("").trimEnd();
}

function findingLocation(anchor: FindingInput["anchor"], input: DiffpanelVerdictInput): { path: string; line: number } | undefined {
  if (!anchor || anchor.commit !== input.expectedHead) return undefined;
  const { path, startLine, endLine, symbol } = anchor;
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine < 1
    || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))) return undefined;
  if (typeof path !== "string" || UNSAFE_TEXT.test(path) || URL_TEXT.test(path) || /[\\:]/.test(path)
    || path.split("/").some(part => !part.trim() || part === "." || part === "..")) return undefined;
  if (redactDisplayText(path, input.secrets) !== path) return undefined;
  if (!input.verifiedAnchors.some(proof => proof.commit === anchor.commit && proof.path === path
    && proof.startLine === startLine && proof.endLine === endLine && proof.symbol === symbol)) return undefined;
  return { path, line: startLine };
}

export function toDevrollVerdict(input: DiffpanelVerdictInput): DevrollVerdict | undefined {
  if (input?.status !== "completed" || input.validation?.valid !== true) return undefined;
  if (!Array.isArray(input.verifiedAnchors) || !Array.isArray(input.secrets)) return undefined;
  if (input.kind === "single") {
    if (input.report?.execution !== "completed") return undefined;
  } else if (input.kind === "panel") {
    if (input.report?.kind !== "reviewfn-panel" || !Array.isArray(input.report.coverageReasons)
      || input.report.coverageReasons.includes(PANEL_CANCELED_REASON)
      || (input.report.requirementsReport && input.report.requirementsReport.execution !== "completed")) return undefined;
  } else return undefined;

  const { change, runId, createdAt, coverage, verdict } = input.report;
  if (!change || !isCommitId(change.headCommit) || change.headCommit !== input.expectedHead
    || typeof runId !== "string" || !SAFE_ID.test(runId) || runId !== input.expectedRunId
    || typeof createdAt !== "string" || !validTimestamp(createdAt) || !Array.isArray(input.report.findings)) return undefined;
  if (coverage !== "complete" && coverage !== "incomplete") return undefined;
  if (verdict !== input.validation.verdict || (verdict !== undefined && verdict !== "needs_verification"
    && (coverage !== "complete" || (verdict !== "ready" && verdict !== "changes_requested")))) return undefined;

  const repository = repositoryIdentity(input);
  if (!repository || [repository, change.headCommit, runId, createdAt]
    .some(value => redactDisplayText(value, input.secrets) !== value)) return undefined;

  const eligible = input.kind === "panel" ? input.report.findings.filter(finding => finding.disposition === "reported") : input.report.findings;
  const findings: DevrollVerdict["findings"] = [];
  for (const finding of eligible.slice(0, MAX_FINDINGS)) {
    if (!SEVERITIES.has(finding.severity) || typeof finding.title !== "string" || !finding.title.trim()) return undefined;
    findings.push({
      severity: finding.severity,
      title: displayTitle(finding.title, input.secrets),
      ...findingLocation(finding.anchor, input),
    });
  }
  return {
    schema: "devroll.verdict/1",
    repository,
    head: change.headCommit,
    runId,
    createdAt,
    kind: input.kind,
    coverage,
    verdict: verdict ?? null,
    findings,
    omitted: eligible.length - findings.length,
  };
}
