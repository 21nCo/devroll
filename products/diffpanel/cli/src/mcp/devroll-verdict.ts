import { isDecisionItem, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { z } from "zod";
import { parseGithubRemote, repositoryKey } from "../host/repositories.js";
import { isRepositoryName } from "../host/settings.js";
import { DiffpanelToolError } from "./errors.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ITEM_ID = "devroll-review";
const REPORT_SOURCE = "Devroll";
const UNSAFE_TEXT = /[<>\p{Cc}\p{Cs}]|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/|\b(?:(?:https?|ftp|file|ssh|git|mailto|data|javascript):|www\.)\S|(?:^|[\s("'=])\/\/\S/i;

function safeDisplayText(value: string): boolean {
  return Boolean(value.trim()) && !UNSAFE_TEXT.test(value) && !URL_TEXT.test(value);
}

function localRepositoryId(value: string): boolean {
  return SAFE_ID.test(value) && !["local", "unknown"].includes(value.toLowerCase());
}

function normalizeBasisRepository(value: string): string | null {
  if (UNSAFE_TEXT.test(value)) return null;
  if (localRepositoryId(value)) return value;
  const name = isRepositoryName(value) ? value : parseGithubRemote(value);
  return name === null ? null : repositoryKey(name);
}

const findingSchema = z.strictObject({
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  title: z.string().refine(
    (value) => value.length <= 480 && [...value].length <= 240 && safeDisplayText(value),
    "Expected safe plain text of at most 240 Unicode code points",
  ),
  path: z.string().refine(
    (value) => safeDisplayText(value) && !/[\\:]/.test(value)
      && value.split("/").every((part) => part.trim() && part !== "." && part !== ".."),
    "Expected a safe repository-relative path",
  ).optional(),
  line: z.int().positive().optional(),
}).refine(({ path, line }) => (path === undefined) === (line === undefined), {
  path: ["line"],
  message: "A finding location requires both path and line",
});

const verdictSchema = z.strictObject({
  schema: z.literal("devroll.verdict/1"),
  repository: z.string().refine(
    (value) => !UNSAFE_TEXT.test(value) && (isRepositoryName(value) || localRepositoryId(value)),
    "Expected owner/repo or a canonical local repository ID",
  ),
  head: z.string().regex(FULL_COMMIT, "Expected a full Git commit ID"),
  runId: z.string().regex(SAFE_ID, "Expected a run ID"),
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/).pipe(z.iso.datetime()),
  kind: z.enum(["single", "panel"]),
  coverage: z.enum(["complete", "incomplete"]),
  verdict: z.enum(["ready", "changes_requested", "needs_verification"]).nullable(),
  findings: z.array(findingSchema).max(20),
  omitted: z.int().nonnegative(),
}).refine(({ coverage, verdict }) => coverage === "complete" || (verdict !== "ready" && verdict !== "changes_requested"), {
  path: ["verdict"],
  message: "This verdict requires complete coverage",
});

const appearance = {
  ready: { label: "Ready", tone: "ok", attention: undefined },
  changes_requested: { label: "Changes requested", tone: "danger", attention: "The review asks for changes." },
  needs_verification: { label: "Needs verification", tone: "warn", attention: "The review could not confirm this change." },
  absent: { label: "No verdict", tone: "warn", attention: "The review gave no verdict." },
} as const;

const severityTone = { critical: "danger", high: "danger", medium: "warn", low: "neutral", info: "neutral" } as const;

export function isGeneratedDevrollReport(value: unknown): boolean {
  const item = value as Partial<ReviewReportItem> | null | undefined;
  return item?.id === ITEM_ID && item.type === "report" && item.report?.source === REPORT_SOURCE;
}

/** Build an informational report item against an already validated review request. */
export function verdictItem(value: unknown, request: ReviewRequest): ReviewReportItem {
  const parsed = verdictSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.flatMap((entry) => {
      const path = entry.path.reduce<string>(
        (path, part) => typeof part === "number" ? `${path}[${part}]` : `${path}.${String(part)}`,
        "$.devrollVerdict",
      );
      return entry.code === "unrecognized_keys"
        ? entry.keys.map((key) => ({ path: `${path}[${JSON.stringify(key)}]`, rule: "Unknown field" }))
        : [{ path, rule: entry.message }];
    });
    throw new DiffpanelToolError("invalid_request", "Invalid devroll.verdict/1 projection.", { issues });
  }

  const { repository, head, runId, createdAt, coverage, verdict, findings, omitted } = parsed.data;
  const expectedRepository = isRepositoryName(repository) ? repositoryKey(repository) : repository;
  const expectedCommit = head.toLowerCase();
  let matched = false;
  for (const [itemIndex, item] of request.items.entries()) {
    if (!isDecisionItem(item)) continue;
    for (const [basisIndex, basis] of item.basis.entries()) {
      if (basis.kind !== "git" || normalizeBasisRepository(basis.repo) !== expectedRepository) continue;
      if (!FULL_COMMIT.test(basis.commit) || basis.commit.toLowerCase() !== expectedCommit) {
        const rule = "A decision's Git basis for this repository has a different or incomplete commit.";
        throw new DiffpanelToolError("invalid_request", rule, {
          issues: [{ path: `$.items[${itemIndex}].basis[${basisIndex}].commit`, rule }],
        });
      }
      matched = true;
    }
  }
  if (!matched) {
    const rule = "devrollVerdict requires a decision with a matching Git repository and commit.";
    throw new DiffpanelToolError("invalid_request", rule, { issues: [{ path: "$.devrollVerdict", rule }] });
  }

  const { label, tone, attention } = appearance[verdict ?? "absent"];
  const incomplete = coverage === "incomplete";
  const attentionItems = [
    ...(attention ? [{ text: attention, tone }] : []),
    ...(incomplete ? [{ text: "The review did not cover the whole change.", tone: "warn" as const }] : []),
  ];
  return {
    id: ITEM_ID,
    type: "report",
    title: "Devroll review",
    summary: `${label} · ${coverage} coverage`,
    report: {
      ...(request.bundle ? { parent: request.bundle.main } : {}),
      source: REPORT_SOURCE,
      // The run's status says whether the review ran to its end; the verdict is in the glance.
      run: { at: createdAt, status: incomplete || verdict === null ? "partial" : "success" },
      glance: { label: "Verdict", value: label, tone: incomplete ? "warn" : tone },
      blocks: [
        ...(attentionItems.length ? [{ type: "list" as const, style: "attention" as const, items: attentionItems }] : []),
        {
          type: "stats",
          items: [
            { label: "Coverage", value: incomplete ? "Incomplete" : "Complete" },
            { label: "Commit", value: head.slice(0, 12) },
            { label: "Run", value: runId },
          ],
        },
        findings.length || omitted ? {
          type: "table",
          title: "Findings",
          columns: [{ label: "Severity" }, { label: "Finding" }, { label: "Location" }],
          rows: findings.map(({ severity, title, path, line }) => ({
            cells: [severity, title, path === undefined ? "" : `${path}:${line}`],
            tone: severityTone[severity],
          })),
          ...(omitted > 0 ? { note: `${omitted} ${omitted === 1 ? "finding" : "findings"} omitted.` } : {}),
        } : { type: "text", text: "The review reported no findings." },
      ],
    },
  };
}
