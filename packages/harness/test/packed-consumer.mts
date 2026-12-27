// Copy this fixture outside the workspace and resolve it against the unpacked tarball.
import assert from "node:assert/strict";
import { createAgentSession, probeAgent, type AgentAdapter } from "../src/index.js";
import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";
import { lineAgent } from "../src/example-adapter.js";
import { agentAdapterProblems } from "../src/kit.js";
import { createCliQueue, startOwnedTurn } from "../src/owned.js";
import { buildCliLaunch, createCliParser } from "../src/protocol.js";
import { assertAdapterConformance, createFakeAgentCli } from "../src/testing.js";

for (const adapter of [claudeCode, codex, lineAgent] satisfies AgentAdapter[]) {
  assert.deepEqual(agentAdapterProblems(adapter), []);
}
for (const entry of [createAgentSession, probeAgent, createCliQueue, startOwnedTurn,
  buildCliLaunch, createCliParser, assertAdapterConformance, createFakeAgentCli]) {
  assert.equal(typeof entry, "function");
}
