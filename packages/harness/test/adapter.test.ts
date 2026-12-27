import { describe, expect, it } from "vitest";

import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";
import lineAgentDefault, { lineAgent } from "../src/example-adapter.js";
import { agentAdapterProblems, defineAgentAdapter, isAgentKind, isSafeAgentMark, KNOWN_AGENT_KINDS, type AgentAdapter, type AgentDescription, type AgentKind } from "../src/index.js";
import { fakeCli, startSession, thrown } from "./helpers.js";

const description: AgentDescription = lineAgent.description!;
const parts = { kind: "my-agent", capabilities: lineAgent.capabilities, description, start: lineAgent.start, probe: lineAgent.probe };

describe("agent kinds", () => {
  it("are open: any lower-case slug names one", () => {
    const kind: AgentKind = "my-agent";
    expect(isAgentKind(kind)).toBe(true);
    expect(KNOWN_AGENT_KINDS).toEqual(["claude-code", "codex"]);
    for (const known of KNOWN_AGENT_KINDS) expect(isAgentKind(known)).toBe(true);
    for (const bad of ["", "My-Agent", "9lives", "a--b", "a-", "has space", "a".repeat(41), "../up", 7, null]) expect(isAgentKind(bad)).toBe(false);
  });
});

describe("the descriptions of the adapters", () => {
  it.each([["claude-code", claudeCode, "CLAUDE_CONFIG_DIR", "session"], ["codex", codex, "CODEX_HOME", "home"], ["line-agent", lineAgent, "LINEAGENT_HOME", "session"]] as const)(
    "%s says what a host needs to show it and set it up", (kind, adapter, variable, mcp) => {
      expect(adapter.kind).toBe(kind);
      expect(agentAdapterProblems(adapter)).toEqual([]);
      expect(adapter.description).toMatchObject({ home: { variable }, mcp, versionFloor: adapter.versionFloor, permissions: ["edit", "read-only"] });
      expect(adapter.capabilities.sessionMcpServers).toBe(mcp === "session");
      expect(isSafeAgentMark(adapter.description!.mark)).toBe(true);
      // Plain data: it survives being sent as JSON.
      expect(JSON.parse(JSON.stringify(adapter.description))).toEqual(adapter.description);
    });

  it("say what a resumed conversation keeps, and how to add an MCP server where the CLI reads them from its home", () => {
    expect(claudeCode.description!.sessionKeeps).toEqual({ model: true, permission: true });
    expect(codex.description!.sessionKeeps).toEqual({ model: true, permission: false });
    expect(claudeCode.homeMcp).toBeUndefined();
    expect(codex.homeMcp!.addArgs("tools", ["node", "server.js", "mcp"])).toEqual(["mcp", "add", "tools", "--", "node", "server.js", "mcp"]);
    expect(codex.homeMcp!.listArgs).toEqual(["mcp", "list", "--json"]);
    expect(claudeCode.description!.models.map((model) => model.id)).toEqual(["opus", "sonnet", "haiku"]);
    expect(codex.description!.models).toEqual([]);
  });

  it("the example is its module's default export", () => {
    expect(lineAgentDefault).toBe(lineAgent);
  });
});

describe("defineAgentAdapter", () => {
  it("builds a frozen adapter whose version floor is the description's", () => {
    const adapter = defineAgentAdapter(parts);
    expect(adapter).toMatchObject({ kind: "my-agent", versionFloor: description.versionFloor, description });
    expect(Object.isFrozen(adapter)).toBe(true);
  });

  it.each<[string, Partial<Parameters<typeof defineAgentAdapter>[0]>, string]>([
    ["a kind that is no slug", { kind: "My Agent" }, "kind must be"],
    ["a missing description", { description: undefined as never }, "description is required"],
    ["a display name that is empty", { description: { ...description, displayName: " " } }, "displayName"],
    ["a home variable that is no variable name", { description: { ...description, home: { variable: "A=B", hint: "x" } } }, "description.home"],
    ["a command that is not text", { description: { ...description, commands: { install: 7 as never, signIn: null, update: null } } }, "description.commands"],
    ["a model without a label", { description: { ...description, models: [{ id: "m", label: "" }] } }, "description.models"],
    ["an unknown permission preset", { description: { ...description, permissions: ["full" as never] } }, "description.permissions"],
    ["a version floor that is no version", { description: { ...description, versionFloor: "new" } }, "versionFloor"],
    ["usage that does not say how tokens are counted", { description: { ...description, usage: { cachedInInput: true, tokens: "all" as never, cost: "turn" } } }, "description.usage"],
    ["a mark with markup in its path", { description: { ...description, mark: { viewBox: "0 0 24 24", path: "M0 0\"/><script>alert(1)</script>" } } }, "description.mark"],
    ["capabilities that disagree with the description", { capabilities: { ...lineAgent.capabilities, sessionMcpServers: false } }, "sessionMcpServers"],
    ["servers read from the home without the commands that add them", { description: { ...description, mcp: "home" }, capabilities: { ...lineAgent.capabilities, sessionMcpServers: false } }, "homeMcp is required"],
    ["a start that is no function", { start: "run" as never }, "start must be a function"],
  ])("refuses %s", (_title, change, message) => {
    const error = thrown(() => defineAgentAdapter({ ...parts, ...change }));
    expect(error).toMatchObject({ code: "HARNESSFN_INVALID_OPTION" });
    expect(error.message).toContain(message);
  });
});

describe("checking a value offered as an adapter", () => {
  it("accepts an adapter from before descriptions existed", () => {
    const { description: _description, ...old } = lineAgent as AgentAdapter & { description?: AgentDescription };
    expect(agentAdapterProblems(old)).toEqual([]);
  });

  it("names what is wrong with anything else", () => {
    expect(agentAdapterProblems(null)).toEqual(["an adapter must be an object"]);
    expect(agentAdapterProblems({ kind: "x" }).length).toBeGreaterThan(3);
    expect(agentAdapterProblems({ ...lineAgent, homeMcp: { listArgs: "mcp list" } })).toEqual(["homeMcp needs addArgs and listArgs"]);
  });
});

describe("a mark", () => {
  it("is safe only as a numeric view box and plain path data", () => {
    expect(isSafeAgentMark({ viewBox: "0 0 256 257", path: "m50.2 170.3l50.3-28.2c-.6 1.2 3e-2 4 5 6z" })).toBe(true);
    expect(isSafeAgentMark({ viewBox: "0 0 24", path: "M0 0" })).toBe(false);
    expect(isSafeAgentMark({ viewBox: "0 0 24 24", path: "M0 0 url(javascript:x)" })).toBe(false);
    expect(isSafeAgentMark({ viewBox: "0 0 24 24\" onload=\"x", path: "M0 0" })).toBe(false);
    expect(isSafeAgentMark({ viewBox: "0 0 24 24", path: "M0 0".repeat(10_000) })).toBe(false);
    expect(isSafeAgentMark(undefined)).toBe(false);
  });
});

it("the example adapter refuses an ambiguous approval id", async () => {
  const ask = { raw: { type: "ask", id: "test-request", tool: "test-tool", input: {} } };
  const cli = fakeCli("line-agent", { turns: [[ask, ask, { notice: "ready" }, { hang: {} }]] });
  const { session, reader } = startSession(lineAgent, cli);
  await session.send({ text: "test request" });
  const { approvalId } = await reader.until("approval.requested");
  await reader.until("notice");
  await expect(session.respond(approvalId, { behavior: "allow" })).rejects.toMatchObject({ code: "HARNESSFN_UNKNOWN_APPROVAL" });
});
