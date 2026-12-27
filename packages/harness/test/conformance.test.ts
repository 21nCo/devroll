import { describe, expect, it } from "vitest";

import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";
import { lineAgent } from "../src/example-adapter.js";
import type { AgentAdapter } from "../src/index.js";
import { assertAdapterConformance, createFakeAgentCli, runAdapterConformance, type FakeAgentCli } from "../src/testing.js";
import { fakeCli, startSession } from "./helpers.js";

const ADAPTERS = [
  { kind: "claude-code", adapter: claudeCode, oldVersion: "2.0.9 (Claude Code)", skipped: [] as string[] },
  { kind: "codex", adapter: codex, oldVersion: "codex-cli 0.99.0", skipped: ["asks the host before a tool and takes the answer"] },
  { kind: "line-agent", adapter: lineAgent, oldVersion: "lineagent 1.1.9", skipped: [] as string[] },
] as const;

describe("adapter conformance", () => {
  it.each(ADAPTERS)("$kind keeps the event contract", async ({ kind, adapter, oldVersion, skipped }) => {
    const made: FakeAgentCli[] = [];
    const report = await assertAdapterConformance(adapter, {
      oldVersion,
      createCli: (script) => {
        const cli = createFakeAgentCli({ kind, script });
        made.push(cli);
        return cli;
      },
    });
    expect(report.passed).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([
      "describes itself", "probes without starting a session", "starts a session and answers with text", "reports tool calls",
      "asks the host before a tool and takes the answer", "cancels a turn and keeps the session", "resumes a conversation by its token",
      "reports a failed turn and a crash", "gives the CLI the chosen home and closes cleanly",
    ]);
    expect(report.checks.filter((check) => check.skipped).map((check) => check.name)).toEqual(skipped);
    expect(made.length).toBeGreaterThan(8);
  }, 60_000);

  it("names what an adapter gets wrong", async () => {
    /** Loses the resume token and reports every tool as successful. */
    const careless: AgentAdapter = {
      ...lineAgent,
      start: (options) => {
        const session = lineAgent.start({ ...options, resumeToken: null });
        const events = (async function* () {
          for await (const event of session.events) yield event.type === "tool.completed" ? { ...event, ok: true } : event;
        })();
        return { ...session, events };
      },
    };
    const options = { createCli: (script: Parameters<typeof createFakeAgentCli>[0]["script"]) => createFakeAgentCli({ kind: "line-agent", script }) };
    const report = await runAdapterConformance(careless, options);
    expect(report.passed).toBe(false);
    expect(report.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
      "reports tool calls", "asks the host before a tool and takes the answer", "resumes a conversation by its token",
    ]);
    await expect(assertAdapterConformance(careless, options)).rejects.toThrow(/does not conform:\n- reports tool calls: /);
  }, 60_000);

  it("refuses a CLI it has no stand-in for, unless its protocol is given", async () => {
    expect(() => createFakeAgentCli({ kind: "unheard-of" })).toThrow("There is no stand-in for the unheard-of CLI");
    expect(() => createFakeAgentCli({ kind: "unheard-of", protocol: { executable: "../escape", version: "x 1.0.0", source: "" } })).toThrow("must be a file name");
    const cli = createFakeAgentCli({ kind: "unheard-of", protocol: { executable: "unheard", version: "unheard 3.2.1", source: "out({ argv, signedIn: config.signedIn });" } });
    try {
      expect((await lineAgent.probe({ executable: cli.executable })).version).toBe("3.2.1");
      expect(cli.executable.endsWith("/unheard")).toBe(true);
    } finally {
      cli.cleanup();
    }
  });
});

describe("the example adapter", () => {
  it("passes the session's settings to its CLI and reads the conversation's size", async () => {
    const cli = fakeCli("line-agent", { turns: [[{ raw: { type: "compacted", before: 90_000, after: 4_000 } }, { notice: "Slow network." }, { text: "Done." }]] });
    const { session, reader } = startSession(lineAgent, cli, { model: "line-small", permission: "read-only", resumeToken: "earlier", appendSystemPrompt: "Be brief.", mcpServers: { tools: { command: "node", args: ["server.js"] } } });
    const turnId = await session.send({ text: "hello" });
    const done = await reader.until("turn.completed");
    expect(cli.invocations()[0]!.argv).toEqual(["run", "--json", "--read-only", "--model", "line-small", "--resume", "earlier", "--mcp", JSON.stringify({ tools: { command: "node", args: ["server.js"] } }), "--instructions=Be brief."]);
    expect(cli.inputs()).toEqual([{ type: "prompt", text: "hello", images: [] }]);
    expect(done.usage).toEqual({ inputTokens: 10, outputTokens: 5, contextTokens: 1200, contextWindow: 200_000 });
    expect(reader.of("context.compacted")).toEqual([{ type: "context.compacted", turnId, trigger: null, preTokens: 90_000, postTokens: 4_000 }]);
    expect(reader.of("notice")).toEqual([{ type: "notice", turnId, level: "warning", text: "Slow network." }]);
    expect(reader.of("session.started")[0]).toMatchObject({ resumeToken: "earlier", model: "line-small" });
  });

  it("stops its process when a turn does not stop when asked, and resumes on the next message", async () => {
    const cli = fakeCli("line-agent", { ignoreInterrupt: true, turns: [[{ tool: { name: "shell" } }, { hang: {} }], [{ text: "Back." }]] });
    const { session, reader } = startSession(lineAgent, cli);
    await session.send({ text: "start" });
    await reader.until("tool.completed");
    await session.cancelTurn();
    expect((await reader.until("turn.completed")).status).toBe("cancelled");
    await session.send({ text: "again" });
    expect((await reader.until("turn.completed")).status).toBe("completed");
    expect(cli.invocations().at(-1)!.argv).toEqual(["run", "--json", "--resume", "fake-session-1"]);
  });
});
