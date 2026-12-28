import { describe, expect, it } from "vitest";

import { PANEL_CANCELED_REASON } from "../src/core/panel/types.js";
import { toDevrollVerdict, type DiffpanelVerdictInput } from "../src/diffpanel.js";

type SingleInput = Extract<DiffpanelVerdictInput, { kind: "single" }>;
type PanelInput = Extract<DiffpanelVerdictInput, { kind: "panel" }>;

const head = "a".repeat(40);
const runId = "test-run";
const createdAt = "2026-01-02T03:04:05.000Z";
const anchor = { commit: head, path: "src/start.ts", startLine: 42, endLine: 43, symbol: "start" };
const finding = { severity: "high", title: "Missing rollback", anchor } as const;

function single(): SingleInput {
  return {
    kind: "single",
    status: "completed",
    validation: { valid: true, verdict: "changes_requested" },
    expectedHead: head,
    expectedRunId: runId,
    repository: { kind: "github", id: "test-owner/test-repo" },
    verifiedAnchors: [{ ...anchor }],
    secrets: ["test-token"],
    report: {
      runId, createdAt,
      change: { repositoryId: "https://github.com/Test-Owner/Test-Repo.git", headCommit: head },
      coverage: "complete", verdict: "changes_requested", execution: "completed",
      findings: [finding],
    },
  };
}

function panel(): PanelInput {
  const input = single();
  return {
    ...input,
    kind: "panel",
    report: {
      ...input.report,
      kind: "reviewfn-panel",
      coverageReasons: [],
      findings: [{ ...finding, disposition: "reported" }],
    },
  };
}

describe("toDevrollVerdict", () => {
  it("copies only projected fields and never emits credential-bearing remotes", () => {
    const input = single();
    const withRetainedFields = {
      ...input.report,
      change: { ...input.report.change, repositoryId: ["https://test-user", `${input.secrets[0]}@github.com/Test-Owner/Test-Repo.git`].join(":") },
      redactedTranscriptArtifact: "test-transcript",
      findings: [{ ...finding, direction: "test-recommendation", trigger: "test-prompt", impact: "test-log" }],
    };

    expect(toDevrollVerdict({ ...input, report: withRetainedFields })).toEqual({
      schema: "devroll.verdict/1",
      repository: "test-owner/test-repo",
      head, runId, createdAt,
      kind: "single", coverage: "complete", verdict: "changes_requested",
      findings: [{ severity: "high", title: "Missing rollback", path: "src/start.ts", line: 42 }],
      omitted: 0,
    });
  });

  it("keeps reported panel findings in order and applies the limit after filtering", () => {
    const input = panel();
    input.report.findings = [
      { ...finding, title: "Dropped", disposition: "dropped" },
      ...Array.from({ length: 23 }, (_, index) => ({
        ...finding, title: `Finding ${index}`, disposition: "reported" as const,
      })),
      { ...finding, title: "Suppressed", disposition: "suppressed" },
    ];

    const verdict = toDevrollVerdict(input);
    expect(verdict?.kind).toBe("panel");
    expect(verdict?.findings.map(item => item.title)).toEqual(Array.from({ length: 20 }, (_, index) => `Finding ${index}`));
    expect(verdict?.omitted).toBe(3);
  });

  it("redacts sensitive text and limits titles by Unicode code points", () => {
    const input = single();
    input.report.findings = [
      { severity: "info", title: "🙂".repeat(239) + "💡overflow" },
      { ...finding, title: `Exposes ${input.secrets[0]}` },
      { ...finding, title: "Unsafe <img src=x> title" },
      { ...finding, title: "See https://example.invalid/details" },
      { ...finding, title: "Control\u0000character" },
    ];

    expect(toDevrollVerdict(input)?.findings.map(item => item.title)).toEqual([
      "🙂".repeat(239) + "💡", "Exposes [REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]",
    ]);
  });

  it.each([
    { ...anchor, commit: "b".repeat(40) },
    { ...anchor, path: "../src/file.ts" },
    { ...anchor, path: "/src/file.ts" },
    { ...anchor, path: "C:\\src\\file.ts" },
    { ...anchor, path: "src//file.ts" },
    { ...anchor, path: "src/test-token.ts" },
    { ...anchor, startLine: 0 },
    { ...anchor, startLine: 1.5 },
    { ...anchor, startLine: undefined },
  ])("omits an ineligible location even when provided as verified (%j)", candidate => {
    const input = single();
    input.report.findings = [{ ...finding, anchor: candidate }];
    input.verifiedAnchors = [candidate];
    expect(toDevrollVerdict(input)?.findings).toEqual([{ severity: "high", title: "Missing rollback" }]);
  });

  it("requires an exact verification record before adding the location", () => {
    const input = single();
    for (const verifiedAnchors of [[], [{ ...anchor, startLine: 41 }], [{ ...anchor, endLine: 42 }], [{ ...anchor, symbol: "stop" }]]) {
      expect(toDevrollVerdict({ ...input, verifiedAnchors })?.findings).toEqual([{ severity: "high", title: "Missing rollback" }]);
    }
  });

  it("displays valid incomplete runs with their own coverage and verdict", () => {
    const input = panel();
    input.report.coverage = "incomplete";
    input.report.coverageReasons = ["Some paths were not inspected."];
    input.report.verdict = "needs_verification";
    input.validation.verdict = "needs_verification";
    expect(toDevrollVerdict(input)).toMatchObject({ coverage: "incomplete", verdict: "needs_verification" });
  });

  it("uses null when the validated result and report both lack a verdict", () => {
    const input = panel();
    delete input.report.verdict;
    delete input.validation.verdict;
    expect(toDevrollVerdict(input)?.verdict).toBeNull();
  });

  it("omits canceled, failed and invalid results", () => {
    const input = single();
    expect(toDevrollVerdict({ ...input, status: "canceled" })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, status: "failed" })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, validation: { valid: false, verdict: "changes_requested" } })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, report: { ...input.report, execution: "failed" } })).toBeUndefined();
    const panelInput = panel();
    panelInput.report.coverageReasons = [PANEL_CANCELED_REASON];
    expect(toDevrollVerdict(panelInput)).toBeUndefined();
  });

  it("refuses stale, malformed and contradictory metadata", () => {
    const input = single();
    expect(toDevrollVerdict({ ...input, expectedRunId: "test-other-run" })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, expectedHead: "b".repeat(40) })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, validation: { valid: true, verdict: "ready" } })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, report: { ...input.report, coverage: "incomplete" } })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, report: { ...input.report, createdAt: "2026-02-30T03:04:05Z" } })).toBeUndefined();
    input.expectedHead = input.report.change.headCommit = head.slice(0, 12);
    expect(toDevrollVerdict(input)).toBeUndefined();
  });

  it("requires a matching canonical repository identity", () => {
    const input = single();
    expect(toDevrollVerdict({ ...input, repository: undefined })).toBeUndefined();
    expect(toDevrollVerdict({ ...input, repository: { kind: "github", id: "test-owner/other-repo" } })).toBeUndefined();
    for (const id of ["local", "unknown", "relative/path", "ssh://example.invalid/test-repo"]) {
      input.report.change.repositoryId = id;
      expect(toDevrollVerdict({ ...input, repository: { kind: "local", id } })).toBeUndefined();
    }
    input.report.change.repositoryId = "test-local-repository";
    expect(toDevrollVerdict({ ...input, repository: { kind: "local", id: "test-local-repository" } })?.repository).toBe("test-local-repository");
  });
});
