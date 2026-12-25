import { writeFileSync } from "node:fs";
import path from "node:path";

import { processExists } from "@devfn/processes";
import { describe, expect, it } from "vitest";

import { claudeCode, createClaudeCodeAdapter } from "../src/claude-code.js";
import { probeAgent } from "../src/index.js";
import { fakeCli, rejection, startSession, waitFor, waitGone } from "./helpers.js";

const userMessages = (inputs: unknown[]) => inputs.filter((input) => (input as { type?: string }).type === "user");

describe("Claude Code adapter", () => {
  it("has the capabilities of a long-lived process that asks before acting", () => {
    expect(claudeCode).toMatchObject({ kind: "claude-code", versionFloor: "2.1.314", capabilities: { approvals: true, streamingText: true, sessionMcpServers: true, presetChangeable: false } });
  });

  it("turns one turn's output into ordered events", async () => {
    const cli = fakeCli("claude-code", { turns: [[
      { text: "Looking.", deltas: ["Look", "ing."] },
      { tool: { name: "Read", input: { file_path: "/project/notes.txt" }, result: "three lines" } },
      { tool: { name: "Bash", input: { command: "false" }, result: "exit 1", isError: true } },
      { text: "All done.", deltas: ["All ", "done."] },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    expect(session.capabilities).toEqual(claudeCode.capabilities);
    const turnId = await session.send({ text: "What is in the notes?" });
    await reader.until("turn.completed");

    expect(reader.types()).toEqual([
      "turn.started", "session.started", "message.completed", "tool.started", "tool.completed", "tool.started", "tool.completed", "message.completed", "turn.completed",
    ]);
    expect(reader.of("session.started")).toEqual([{ type: "session.started", sessionId: "fake-session-1", resumeToken: "fake-session-1", model: "fake-model", cliVersion: "2.1.355" }]);
    const [first, last] = reader.of("message.completed");
    expect(first).toMatchObject({ turnId, text: "Looking.", final: false });
    expect(last).toMatchObject({ turnId, text: "All done.", final: true });
    expect(first!.messageId).not.toBe(last!.messageId);
    for (const message of [first!, last!]) {
      const streamed = reader.of("message.delta").filter((delta) => delta.messageId === message.messageId).map((delta) => delta.text).join("");
      expect(streamed).toBe(message.text);
    }
    expect(reader.of("tool.started")).toMatchObject([{ name: "Read", summary: "/project/notes.txt" }, { name: "Bash", summary: "false" }]);
    expect(reader.of("tool.completed")).toMatchObject([{ ok: true, summary: "three lines" }, { ok: false, summary: "exit 1" }]);
    expect(reader.of("tool.completed").map((event) => event.toolCallId)).toEqual(reader.of("tool.started").map((event) => event.toolCallId));
    expect(reader.seen.at(-1)).toEqual({ type: "turn.completed", turnId, status: "completed", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3, costUsd: 0.01 }, error: null });
    expect(userMessages(cli.inputs())).toEqual([{ type: "user", message: { role: "user", content: "What is in the notes?" } }]);
  });

  it("starts the CLI as a streaming session that edits files and asks the host", async () => {
    const cli = fakeCli("claude-code");
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "hello" });
    await reader.until("turn.completed");
    expect(cli.invocations()[0]!.argv).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
      "--permission-mode", "acceptEdits", "--permission-prompt-tool", "stdio",
    ]);
  });

  it("passes the model, resume token, MCP servers, extra instructions and the read-only mode", async () => {
    const cli = fakeCli("claude-code");
    const mcpServers = { preview: { command: "node", args: ["preview-server.js"], env: { PREVIEW_PORT: "4100" } } };
    const { session, reader } = startSession(claudeCode, cli, { model: "fake-large", resumeToken: "earlier-session", permission: "read-only", mcpServers, appendSystemPrompt: "--be brief" });
    await session.send({ text: "hello" });
    expect(await reader.until("session.started")).toMatchObject({ sessionId: "earlier-session", resumeToken: "earlier-session", model: "fake-large" });
    expect(cli.invocations()[0]!.argv).toEqual([
      "-p", "--mcp-config", JSON.stringify({ mcpServers }),
      "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
      "--permission-mode", "plan", "--permission-prompt-tool", "stdio",
      "--model", "fake-large", "--resume", "earlier-session", "--append-system-prompt=--be brief",
    ]);
  });

  it("runs several turns in one process", async () => {
    const cli = fakeCli("claude-code", { turns: [[{ text: "One." }], [{ text: "Two." }]] });
    const { session, reader } = startSession(claudeCode, cli);
    const first = await session.send({ text: "first" });
    await reader.until("turn.completed");
    const second = await session.send({ text: "second" });
    await reader.until("turn.completed");
    expect(first).not.toBe(second);
    expect(reader.of("message.completed")).toMatchObject([{ turnId: first, text: "One." }, { turnId: second, text: "Two." }]);
    expect(reader.of("session.started")).toHaveLength(1);
    expect(cli.invocations()).toHaveLength(1);
    expect(userMessages(cli.inputs())).toHaveLength(2);
  });

  it("sends attached images as content blocks", async () => {
    const cli = fakeCli("claude-code");
    const image = path.join(cli.directory, "screenshot.png");
    const bytes = Buffer.from("not really a picture");
    writeFileSync(image, bytes);
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "What is wrong here?", attachments: [{ path: image, mediaType: "image/png" }] });
    await reader.until("turn.completed");
    expect(userMessages(cli.inputs())).toEqual([{ type: "user", message: { role: "user", content: [
      { type: "text", text: "What is wrong here?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } },
    ] } }]);
  });

  it("fails the turn, not the session, when an attachment cannot be read", async () => {
    const cli = fakeCli("claude-code");
    const { session, reader } = startSession(claudeCode, cli);
    await rejection(session.send({ text: "look", attachments: [{ path: path.join(cli.directory, "missing.png"), mediaType: "image/png" }] }));
    expect(await reader.until("turn.completed")).toMatchObject({ status: "failed" });
    await session.send({ text: "hello" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed" });
  });

  it.each([
    { decision: { behavior: "allow" } as const, response: { behavior: "allow", updatedInput: { command: "npm test" } }, result: { ok: true, summary: "12 passed" } },
    { decision: { behavior: "deny", message: "Not now." } as const, response: { behavior: "deny", message: "Not now." }, result: { ok: false, summary: "Not now." } },
  ])("asks the host before a tool runs and passes on a $decision.behavior answer", async ({ decision, response, result }) => {
    const cli = fakeCli("claude-code", { turns: [[
      { tool: { name: "Bash", input: { command: "npm test" }, description: "Run the test suite", approval: true, result: "12 passed" } },
      { text: "Finished." },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    const turnId = await session.send({ text: "Run the tests." });
    const request = await reader.until("approval.requested");
    expect(request).toMatchObject({ turnId, toolName: "Bash", summary: "Run the test suite", input: { command: "npm test" } });
    expect(await rejection(session.respond("no-such-request", decision))).toMatchObject({ code: "HARNESSFN_UNKNOWN_APPROVAL" });

    await session.respond(request.approvalId, decision);
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed" });
    expect(reader.types()).toEqual(["turn.started", "session.started", "tool.started", "approval.requested", "approval.resolved", "tool.completed", "message.completed", "turn.completed"]);
    expect(reader.of("approval.resolved")).toEqual([{ type: "approval.resolved", turnId, approvalId: request.approvalId, behavior: decision.behavior }]);
    expect(reader.of("tool.completed")).toMatchObject([result]);
    expect(cli.inputs().filter((input) => (input as { type?: string }).type === "control_response")).toEqual([
      { type: "control_response", response: { subtype: "success", request_id: request.approvalId, response } },
    ]);
    expect(await rejection(session.respond(request.approvalId, decision))).toMatchObject({ code: "HARNESSFN_UNKNOWN_APPROVAL" });
  });

  it("interrupts a turn and keeps the same process for the next one", async () => {
    const cli = fakeCli("claude-code", { turns: [[{ text: "Thinking.", final: false }, { hang: {} }], [{ text: "Back." }]] });
    const { session, reader } = startSession(claudeCode, cli);
    const turnId = await session.send({ text: "Start something long." });
    await reader.until("session.started");
    await session.cancelTurn();
    expect(await reader.until("turn.completed")).toMatchObject({ turnId, status: "cancelled", error: null });

    await session.send({ text: "Still there?" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed" });
    expect(reader.of("message.completed").at(-1)).toMatchObject({ text: "Back.", final: true });
    expect(cli.invocations()).toHaveLength(1);
    expect(processExists(cli.invocations()[0]!.pid)).toBe(true);
    await session.cancelTurn();
  });

  it("stops the process when an interrupt is not honoured, and resumes on the next message", async () => {
    const cli = fakeCli("claude-code", { turns: [[{ hang: { child: true } }], [{ text: "Back." }]], ignoreInterrupt: true });
    const { session, reader } = startSession(createClaudeCodeAdapter({ interruptGraceMs: 100 }), cli);
    const turnId = await session.send({ text: "Start something long." });
    await waitFor(() => cli.children().length === 1, "the agent's child process");
    const pids = [cli.invocations()[0]!.pid, ...cli.children()];
    await session.cancelTurn();
    expect(await reader.until("turn.completed")).toMatchObject({ turnId, status: "cancelled" });
    await waitGone(pids);

    await session.send({ text: "Still there?" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed" });
    const [, resumed] = cli.invocations();
    expect(resumed!.argv.slice(-2)).toEqual(["--resume", "fake-session-1"]);
    expect(reader.of("session.started")).toHaveLength(1);
    expect(reader.of("session.ended")).toEqual([]);
  });

  it("reports a failed turn and stays usable", async () => {
    const cli = fakeCli("claude-code", { turns: [[{ fail: "The model is overloaded." }], [{ text: "Fine now." }]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "hello" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "failed", error: "The model is overloaded." });
    await session.send({ text: "again" });
    expect(await reader.until("turn.completed")).toMatchObject({ status: "completed", error: null });
  });

  it("reads the version and sign-in state without starting a session", async () => {
    const cli = fakeCli("claude-code", { account: "person@example.com" });
    expect(await probeAgent({ adapter: claudeCode, executable: cli.executable })).toEqual({
      installed: true, version: "2.1.355", meetsVersionFloor: true, signedIn: true, account: "person@example.com", error: null,
    });
    expect(cli.invocations().map((invocation) => invocation.argv)).toEqual([["--version"], ["auth", "status"]]);
  });
});
