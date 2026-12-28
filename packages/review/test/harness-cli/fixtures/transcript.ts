import { tmpdir } from "node:os";

import { DEFAULT_CONFIG, DEFAULT_POLICY } from "../../../src/core/defaults.js";
import { lensOutputSchema } from "../../../src/core/panel/schema.js";
import type { SlotHarnessInput } from "../../../src/core/panel/coordinator.js";
import type { CommandRunner } from "../../../src/core/process.js";

export function transcriptFixture(stdout: string, executable: string, argv: readonly string[]): { input: SlotHarnessInput; runner: CommandRunner } {
  const runner: CommandRunner = async (_command, args) => ({
    code: 0, signal: null, stdout: args.includes("--version") ? "fake-cli version 1.2.3\n" : stdout,
    stderr: "", timedOut: false, canceled: false,
  });
  const input: SlotHarnessInput = {
    runId: "run", workspace: tmpdir(),
    change: { repositoryId: "repo", host: "local", targetBranch: "main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), diffDigest: "c".repeat(64), changedPaths: ["src/index.ts"], capturedAt: "2026-01-01T00:00:00.000Z" },
    context: { version: 1, sources: [], selection: { candidates: [], selected: [], rule: "none" }, limits: { maxSources: 1, maxBytes: 1, maxDepth: 1 }, incompleteReasons: [], digest: "d".repeat(64) },
    policy: { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: 8_000_000, harnessTimeoutMs: 60_000 } },
    configuration: {
      ...DEFAULT_CONFIG,
      harness: { adapter: "cli", version: "1", executable, profile: "fake", profileDefinition: { argv: [...argv], promptVia: "stdin", outputVia: "stdout-last-json", envAllowlist: [], modelReport: "none", capabilities: { structuredOutput: false, sandbox: "tree-verified-only" }, versionArgv: [...argv, "--version"] } },
      inference: { provider: "fixture", model: "fixture-model", auth: "api-key", credentialEnv: "REVIEW_AUTH" },
    },
    testReceipts: [], prompt: "Review the change.", outputSchema: lensOutputSchema,
  };
  return { input, runner };
}
