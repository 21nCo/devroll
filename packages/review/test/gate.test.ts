import { afterEach, expect, it, vi } from "vitest";
import * as single from "../src/core/coordinator.js";
import * as panel from "../src/core/panel/coordinator.js";
import { panelPolicyDigest } from "../src/core/panel/validate.js";
import { PANEL_CANCELED_REASON, type PanelPolicy, type PanelReport } from "../src/core/panel/types.js";
import { sha256 } from "../src/core/canonical.js";
import type { ReviewReport, TestReceipt, Verdict } from "../src/core/types.js";
import { decideGate, gateExit, type GateReason, type LiveReview } from "../src/gate.js";

vi.mock("../src/core/coordinator.js", async load => ({ ...await load<typeof single>() }));
vi.mock("../src/core/panel/coordinator.js", async load => ({ ...await load<typeof panel>() }));
afterEach(() => vi.restoreAllMocks());

const base = "a".repeat(40);
const head = "b".repeat(40);
const change = { baseCommit: base, headCommit: head, repositoryId: "https://github.com/test-owner/test-repo.git", pullRequest: 12 };
const expected = { expectedRepository: change.repositoryId, expectedBase: base, expectedHead: head, expectedPullRequest: 12, canceled: false };
const live = { runId: "test-run", cleanupConfirmed: true, configuredTestsVerified: true };

function singleResult(verdict: Verdict | undefined = "ready", coverage: "complete" | "incomplete" = "complete") {
  return {
    ...expected, kind: "single" as const, expectedAttemptId: "test-attempt", live: { ...live },
    report: { change: { ...change }, runId: "test-run", attemptId: "test-attempt", execution: "completed", coverage, verdict } as ReviewReport,
    validation: { valid: true, verdict, coverage, warnings: [], errors: [] },
  };
}

function panelResult() {
  const panelPolicy: PanelPolicy = {
    version: 1, quorum: { stage1: 0, stage2: 0 }, requirementsSlot: null, incremental: "full",
    slots: [{
      id: "test-slot", stage: 1, harness: { adapter: "codex", version: "1" }, lens: "general",
      inference: { provider: "openai", model: "fixture", auth: "api-key" }, budget: { timeoutMs: 1000, maxOutputBytes: 1024 },
    }],
  };
  const validation = { valid: true, verdict: "needs_verification" as const, issues: [] };
  return {
    ...expected, kind: "panel" as const, live: { ...live, panelPolicy, originalValidation: validation }, validation,
    report: { kind: "reviewfn-panel", change: { ...change }, runId: "test-run", panelPolicyDigest: panelPolicyDigest(panelPolicy),
      slotRuns: [], coverage: "complete", coverageReasons: [], verdict: "needs_verification" } as unknown as PanelReport,
    quorum: [{ stage: 1 as const, required: 0, completed: 0, met: true }, { stage: 2 as const, required: 0, completed: 0, met: true }],
  };
}

function assertDecision(input: LiveReview, reason: GateReason, exit: number) {
  const decision = decideGate(input);
  expect(decision).toEqual({ passed: exit === 0, reason });
  expect(gateExit(decision)).toBe(exit);
}

it.each([
  ["ready", 0], ["changes_requested", 5], ["needs_verification", 5],
] as const)("decides from a validated complete %s result", (verdict, exit) => {
  vi.spyOn(single, "isLiveReviewEvidence").mockReturnValue(true);
  assertDecision(singleResult(verdict), verdict, exit);
});

it("refuses a saved report even when validation and identity fields are supplied", () => {
  const input = singleResult();
  input.report = JSON.parse(JSON.stringify(input.report));
  assertDecision(input, "invalid", 1);
});

it("refuses mismatched repositories, refs, PR presence, run and attempt IDs", () => {
  vi.spyOn(single, "isLiveReviewEvidence").mockReturnValue(true);
  for (const patch of [{ expectedRepository: "different" }, { expectedBase: head }, { expectedHead: base },
    { expectedPullRequest: undefined }, { live: { ...live, runId: "other" } }, { expectedAttemptId: "other" }]) {
    assertDecision({ ...singleResult(), ...patch }, "stale", 1);
  }
});

it("checks cancellation, terminal, validation and cleanup ahead of incomplete coverage", () => {
  vi.spyOn(single, "isLiveReviewEvidence").mockReturnValue(true);
  const input = singleResult("needs_verification", "incomplete");
  assertDecision(input, "incomplete", 2);
  assertDecision({ ...input, live: { ...live, cleanupConfirmed: false } }, "failed", 1);
  assertDecision({ ...input, canceled: true }, "canceled", 4);
  assertDecision({ ...input, report: { ...input.report, execution: "failed" } }, "failed", 1);
  assertDecision({ ...input, validation: { ...input.validation, valid: false } }, "invalid", 1);
  assertDecision({ ...input, validation: { ...input.validation, verdict: "ready" } }, "invalid", 1);
  const complete = singleResult();
  assertDecision({ ...complete, report: { ...complete.report, verdict: undefined }, validation: { ...complete.validation, verdict: undefined } }, "invalid", 1);
  assertDecision({ ...complete, live: { ...live, configuredTestsVerified: false } }, "incomplete", 2);
});

it("does not pass without verified requirements, both quorums and full-change coverage", () => {
  vi.spyOn(panel, "isLivePanelEvidence").mockReturnValue(true);
  const input = panelResult();
  assertDecision(input, "needs_verification", 5);
  assertDecision({ ...input, quorum: [] }, "quorum", 2);
  assertDecision({ ...input, quorum: [input.quorum[0], input.quorum[0]] }, "quorum", 2);
  assertDecision({ ...input, quorum: [{ ...input.quorum[0], completed: 1 }, input.quorum[1]] }, "quorum", 2);
  assertDecision({ ...input, report: { ...input.report, coverageReasons: [PANEL_CANCELED_REASON] } }, "canceled", 4);
  assertDecision({ ...input, report: { ...input.report, coverage: "incomplete" } }, "incomplete", 2);
  const panelPolicy = { ...input.live.panelPolicy, incremental: "delta" as const };
  const report = { ...input.report, panelPolicyDigest: panelPolicyDigest(panelPolicy), changeDetail: { since: base } as PanelReport["changeDetail"] };
  assertDecision({ ...input, expectedSince: base, live: { ...input.live, panelPolicy }, report }, "incomplete", 2);
  assertDecision({ ...input, report: { ...input.report, verdict: "ready", requirementsReport: singleResult().report },
    validation: { ...input.validation, verdict: "ready" } }, "invalid", 1);
});

it("requires a one-to-one correspondence between commands and successful receipts with verifiable logs", async () => {
  const argv = ["fixture-test", "literal argument"];
  const digest = sha256("fixture log");
  const store = { get: async () => Buffer.from("fixture log") };
  const receipt: TestReceipt = {
    id: `test-0-${sha256(JSON.stringify(argv)).slice(0, 12)}`, command: argv, cwd: ".", commit: head,
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", runtimeMs: 1000, exitCode: 0, signal: null,
    canceled: false, timedOut: false, stdoutArtifact: `test-stdout-${digest}`, stderrArtifact: `test-stderr-${digest}`,
    stdoutDigest: digest, stderrDigest: digest, limitations: [],
  };
  await expect(single.verifyConfiguredTests([argv], [receipt], head, store)).resolves.toBe(true);
  for (const receipts of [[], [receipt, receipt], [{ ...receipt, command: ["other"] }], [{ ...receipt, commit: base }],
    [{ ...receipt, stderrArtifact: undefined }], [{ ...receipt, exitCode: 1 }], [{ ...receipt, timedOut: true }]]) {
    await expect(single.verifyConfiguredTests([argv], receipts, head, store)).resolves.toBe(false);
  }
  await expect(single.verifyConfiguredTests([], [receipt], head, store)).resolves.toBe(false);
  await expect(single.verifyConfiguredTests([argv], [receipt], head, { get: async () => Buffer.from("wrong log") })).resolves.toBe(false);
});
