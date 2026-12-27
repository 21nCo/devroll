import type { ReviewDecisionItem, ReviewRequest } from "diffpanel";
import { describe, expect, it } from "vitest";
import { verdictItem } from "./devroll-verdict.js";

const head = "ab".repeat(20);
const projection = {
  schema: "devroll.verdict/1",
  repository: "octo/widget",
  head,
  runId: "test-run",
  createdAt: "2026-06-01T08:00:00Z",
  kind: "panel",
  coverage: "complete",
  verdict: "changes_requested",
  findings: [{ severity: "high", title: "Missing rollback", path: "src/start.ts", line: 42 }],
  omitted: 1,
};

type Basis = ReviewDecisionItem["basis"];

function request(basis: Basis = [{ kind: "git", repo: "Octo/Widget", ref: "main", commit: head }]): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId: "test-review",
    revision: 1,
    title: "Rollout",
    ask: "Choose when to roll out.",
    requestedBy: { agent: "Test operator" },
    createdAt: projection.createdAt,
    groups: [{ id: "change", title: "Change" }],
    items: [{
      id: "release",
      title: "Release",
      group: "change",
      summary: "Test the rollout.",
      actions: [
        { id: "now", kind: "accept", label: "Release", outcome: "Roll out today." },
        { id: "later", kind: "later", label: "Delay", outcome: "Roll out next week." },
      ],
      recommended: "now",
      recommendationReason: "The previous release passed.",
      comment: { requiredFor: [] },
      basis,
    }],
  };
}

describe("Devroll verdict report item", () => {
  it("uses the fixed informational item and preserves finding order in plain cells", () => {
    const title = "[Rollback](r:test) needs a check";
    expect(verdictItem({
      ...projection,
      findings: [...projection.findings, { severity: "info", title }],
    }, request())).toEqual({
      id: "devroll-review",
      type: "report",
      title: "Devroll review",
      summary: "Changes requested · complete coverage",
      report: {
        source: "Devroll",
        run: { at: projection.createdAt, status: "success" },
        glance: { label: "Verdict", value: "Changes requested", tone: "danger" },
        blocks: [
          { type: "list", style: "attention", items: [{ text: "The review asks for changes.", tone: "danger" }] },
          {
            type: "stats",
            items: [
              { label: "Coverage", value: "Complete" },
              { label: "Commit", value: head.slice(0, 12) },
              { label: "Run", value: "test-run" },
            ],
          },
          {
            type: "table",
            title: "Findings",
            columns: [{ label: "Severity" }, { label: "Finding" }, { label: "Location" }],
            rows: [
              { cells: ["high", "Missing rollback", "src/start.ts:42"], tone: "danger" },
              { cells: ["info", title, ""], tone: "neutral" },
            ],
            note: "1 finding omitted.",
          },
        ],
      },
    });
  });

  it.each([
    { coverage: "complete", verdict: "ready", status: "success", tone: "ok", attention: [] },
    { coverage: "complete", verdict: "changes_requested", status: "success", tone: "danger", attention: ["The review asks for changes."] },
    { coverage: "complete", verdict: "needs_verification", status: "success", tone: "warn", attention: ["The review could not confirm this change."] },
    { coverage: "incomplete", verdict: "needs_verification", status: "partial", tone: "warn",
      attention: ["The review could not confirm this change.", "The review did not cover the whole change."] },
    { coverage: "complete", verdict: null, status: "partial", tone: "warn", attention: ["The review gave no verdict."] },
    { coverage: "incomplete", verdict: null, status: "partial", tone: "warn",
      attention: ["The review gave no verdict.", "The review did not cover the whole change."] },
  ])("maps $coverage coverage with verdict $verdict to $status and $tone", ({ coverage, verdict, status, tone, attention }) => {
    const { report } = verdictItem({ ...projection, coverage, verdict }, request());
    expect(report).toMatchObject({ run: { status }, glance: { tone } });
    expect(report.blocks.flatMap((block) => block.type === "list" ? block.items.map(({ text }) => text) : [])).toEqual(attention);
  });

  it("says so when the review reported no findings", () => {
    const { report } = verdictItem({ ...projection, verdict: "ready", findings: [], omitted: 0 }, request());
    expect(report.blocks.at(-1)).toEqual({ type: "text", text: "The review reported no findings." });
  });

  it("matches full hexadecimal IDs and normalized GitHub repository names", () => {
    const sha256 = "ab".repeat(32);
    const basis: Basis = [{ kind: "git", repo: "git@github.com:Octo/Widget.git", ref: "main", commit: sha256.toUpperCase() }];
    const item = verdictItem({ ...projection, head: sha256 }, request(basis));
    expect(item.id).toBe("devroll-review");
  });

  it.each([
    "github.com:Octo/Widget.git",
    "test-user@GITHUB.COM:Octo/Widget.git/",
    "ssh://github.com/Octo/Widget.git",
    "ssh://test-user@GITHUB.COM:22/Octo/Widget.git/",
    "https://GITHUB.COM:443/Octo/Widget.git/",
  ])("matches %s and refuses conflicting commits under that spelling", repo => {
    const basis = { kind: "git" as const, repo, ref: "main", commit: head };
    expect(verdictItem(projection, request([basis])).id).toBe("devroll-review");
    expect(() => verdictItem(projection, request([
      { ...basis, repo: "Octo/Widget" },
      { ...basis, commit: "cd".repeat(20) },
    ]))).toThrow(/different or incomplete commit/);
  });

  it("requires an exact match for opaque local repository IDs", () => {
    const value = { ...projection, repository: "Test-checkout" };
    const basis: Basis = [{ kind: "git", repo: value.repository, ref: "main", commit: head }];
    expect(verdictItem(value, request(basis)).id).toBe("devroll-review");
    expect(() => verdictItem({ ...value, repository: "test-checkout" }, request(basis))).toThrow(/matching Git repository/);
  });

  it("rejects missing matches and conflicting commits even when another basis matches", () => {
    expect(() => verdictItem(projection, request([]))).toThrow(/matching Git repository/);
    expect(() => verdictItem(projection, request([
      { kind: "git", repo: "example/other", ref: "main", commit: head },
    ]))).toThrow(/matching Git repository/);
    for (const commit of ["cd".repeat(20), head.slice(0, 12)]) {
      expect(() => verdictItem(projection, request([
        { kind: "git", repo: "Octo/Widget", ref: "main", commit: head },
        { kind: "git", repo: "https://github.com/octo/widget.git", ref: "old", commit },
      ]))).toThrow(/different or incomplete commit/);
    }
  });

  it.each([
    ["null", null],
    ["unsupported schema", { ...projection, schema: "devroll.verdict/2" }],
    ["unknown field", { ...projection, prompt: "test prompt" }],
    ["canceled status", { ...projection, status: "canceled" }],
    ["canceled verdict", { ...projection, verdict: "canceled" }],
    ["invalid verdict for coverage", { ...projection, coverage: "incomplete", verdict: "ready" }],
    ["ambiguous repository", { ...projection, repository: "local" }],
    ["raw repository URL", { ...projection, repository: "https://github.com/octo/widget" }],
    ["abbreviated head", { ...projection, head: head.slice(0, 12) }],
    ["nonexistent date", { ...projection, createdAt: "2026-02-30T08:00:00Z" }],
    ["control in run ID", { ...projection, runId: "test-run\n" }],
    ["negative omitted count", { ...projection, omitted: -1 }],
    ["too many findings", { ...projection, findings: Array.from({ length: 21 }, () => projection.findings[0]) }],
  ])("rejects %s", (_label, value) => {
    expect(() => verdictItem(value, request())).toThrow(/Invalid devroll.verdict/);
  });

  it.each([
    { title: "Line\nbreak" },
    { title: "Left to \u202eright" },
    { title: "<img>" },
    { title: "Open https://example.test/path" },
    { title: "🔍".repeat(241) },
    { path: "/src/start.ts" },
    { path: "C:\\src\\start.ts" },
    { path: "src/../start.ts" },
    { path: "src//start.ts" },
    { path: undefined },
    { line: undefined },
    { line: 0 },
    { url: "https://example.test/path" },
  ])("rejects unsafe or malformed finding fields %o", (fields) => {
    expect(() => verdictItem({ ...projection, findings: [{ ...projection.findings[0], ...fields }] }, request()))
      .toThrow(/Invalid devroll.verdict/);
  });

  it("accepts 20 findings with titles of 240 Unicode code points", () => {
    const title = "🔍".repeat(240);
    const findings = Array.from({ length: 20 }, () => ({ severity: "low", title }));
    const table = verdictItem({ ...projection, findings }, request()).report.blocks.at(-1);
    expect(table).toMatchObject({ rows: Array.from({ length: 20 }, () => ({ cells: ["low", title, ""] })) });
  });
});
