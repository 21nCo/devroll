// Copy this fixture outside the workspace and resolve it against the unpacked tarball.
import assert from "node:assert/strict";
import { createAgentSession, probeAgent, type AgentAdapter } from "@devroll/harness";
import { claudeCode } from "@devroll/harness/claude-code";
import { codex } from "@devroll/harness/codex";
import example, { lineAgent } from "@devroll/harness/example";
import { agentAdapterProblems, runProcessGroup, type CommandRunner } from "@devroll/harness/kit";
import { createCliQueue, startOwnedTurn } from "@devroll/harness/owned";
import { buildCliLaunch, createCliParser } from "@devroll/harness/protocol";
import { assertAdapterConformance, createFakeAgentCli } from "@devroll/harness/testing";

assert.equal(example, lineAgent);
const runner: CommandRunner = runProcessGroup;
for (const adapter of [claudeCode, codex, lineAgent] satisfies AgentAdapter[]) {
  assert.deepEqual(agentAdapterProblems(adapter), []);
}
for (const entry of [runner, createAgentSession, probeAgent, createCliQueue, startOwnedTurn,
  buildCliLaunch, createCliParser, assertAdapterConformance, createFakeAgentCli]) {
  assert.equal(typeof entry, "function");
}
