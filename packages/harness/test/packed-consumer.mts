// Copy this fixture outside the workspace and resolve it against the unpacked tarball.
import assert from "node:assert/strict";
import { createAgentSession, probeAgent, type AgentAdapter } from "@harnessfn/core";
import { claudeCode } from "@harnessfn/core/claude-code";
import { codex } from "@harnessfn/core/codex";
import { lineAgent } from "@harnessfn/core/example";
import { agentAdapterProblems } from "@harnessfn/core/kit";
import { createCliQueue, startOwnedTurn } from "@harnessfn/core/owned";
import { buildCliLaunch, createCliParser } from "@harnessfn/core/protocol";
import { assertAdapterConformance, createFakeAgentCli } from "@harnessfn/core/testing";

for (const adapter of [claudeCode, codex, lineAgent] satisfies AgentAdapter[]) {
  assert.deepEqual(agentAdapterProblems(adapter), []);
}
for (const entry of [createAgentSession, probeAgent, createCliQueue, startOwnedTurn,
  buildCliLaunch, createCliParser, assertAdapterConformance, createFakeAgentCli]) {
  assert.equal(typeof entry, "function");
}
