import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { processExists } from "@devroll/dev/processes";
import { describe, expect, it, vi } from "vitest";

import { claudeCode, createClaudeCodeAdapter } from "../src/claude-code.js";
import { probeAgent } from "../src/index.js";
import { fakeCli, rejection, startSession, waitFor, waitGone } from "./helpers.js";

const settingsStay = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const removeFile: typeof fs.rmSync = (target, options) => {
    if (settingsStay.on && path.basename(String(target)).startsWith("devroll-mcp-")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    fs.rmSync(target, options);
  };
  return { ...fs, rmSync: removeFile };
});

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
    expect(reader.seen.at(-1)).toEqual({ type: "turn.completed", turnId, status: "completed", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3, cacheCreationInputTokens: 0, costUsd: 0.01, contextTokens: 13, contextWindow: 200_000 }, error: null });
    expect(userMessages(cli.inputs())).toEqual([{ type: "user", message: { role: "user", content: "What is in the notes?" } }]);
  });

  it("reports the conversation's size from the last model call, not from the turn's sums", async () => {
    const call = (id: string, read: number, created: number, block: unknown) => ({
      type: "assistant", parent_tool_use_id: null,
      message: { id, model: "claude-large-1", role: "assistant", content: [block], usage: { input_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: created, output_tokens: 9 } },
    });
    const cli = fakeCli("claude-code", { turns: [[
      { raw: call("msg_a", 14_000, 8_000, { type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: "/project/a.txt" } }) },
      // A sub-agent's call belongs to another conversation and does not count.
      { raw: { ...call("msg_sub", 900_000, 0, { type: "text", text: "inside" }), parent_tool_use_id: "toolu_a" } },
      { raw: call("msg_b", 22_000, 400, { type: "text", text: "Read it." }) },
      { raw: {
        type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0.02,
        usage: { input_tokens: 4, output_tokens: 181, cache_read_input_tokens: 36_000, cache_creation_input_tokens: 8_400 },
        modelUsage: { "claude-small-1": { contextWindow: 200_000 }, "claude-large-1": { contextWindow: 1_000_000 } },
      } },
      { hang: {} },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "read" });
    expect((await reader.until("turn.completed")).usage).toEqual({
      inputTokens: 4, outputTokens: 181, cachedInputTokens: 36_000, cacheCreationInputTokens: 8_400, costUsd: 0.02, contextTokens: 22_402, contextWindow: 1_000_000,
    });
  });

  it("leaves the size and window out when the CLI reports neither", async () => {
    const cli = fakeCli("claude-code", { turns: [[
      { raw: { type: "result", subtype: "success", is_error: false, result: "", usage: { input_tokens: 7, output_tokens: 2 }, modelUsage: { a: { contextWindow: 1 }, b: { contextWindow: 2 } } } },
      { hang: {} },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "hello" });
    expect((await reader.until("turn.completed")).usage).toEqual({ inputTokens: 7, outputTokens: 2 });
  });

  it("reads the size from the result's last iteration when no message carried one", async () => {
    const iteration = (read: number) => ({ type: "message", input_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 3 });
    const cli = fakeCli("claude-code", { turns: [[
      { raw: { type: "result", subtype: "success", is_error: false, result: "", usage: { input_tokens: 2, output_tokens: 6, iterations: [iteration(500), iteration(700)] }, modelUsage: { only: { contextWindow: 200_000 } } } },
      { hang: {} },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "hello" });
    expect((await reader.until("turn.completed")).usage).toEqual({ inputTokens: 2, outputTokens: 6, contextTokens: 701, contextWindow: 200_000 });
  });

  it("says when the CLI compacted the conversation, and takes the size after it", async () => {
    const cli = fakeCli("claude-code", { turns: [[
      { text: "Before." },
      { raw: { type: "system", subtype: "compact_boundary", session_id: "fake-session-1", compact_metadata: { trigger: "auto", pre_tokens: 167_000, post_tokens: 9_500 } } },
      { raw: { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "surprise" } } },
      { raw: { type: "system", subtype: "compact_boundary" } },
      { raw: { type: "system", subtype: "status", status: "compacting" } },
    ]] });
    const { session, reader } = startSession(claudeCode, cli);
    const turnId = await session.send({ text: "go on" });
    const done = await reader.until("turn.completed");
    expect(reader.of("context.compacted")).toEqual([
      { type: "context.compacted", turnId, trigger: "auto", preTokens: 167_000, postTokens: 9_500 },
      { type: "context.compacted", turnId, trigger: null, preTokens: null, postTokens: null },
      { type: "context.compacted", turnId, trigger: null, preTokens: null, postTokens: null },
    ]);
    // Nothing was read after the last summary, so the size is unknown rather than the size before it.
    expect(done.usage).not.toHaveProperty("contextTokens");
    expect(reader.of("notice")).toEqual([]);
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
    const { argv } = cli.invocations()[0]!;
    const config = argv[2]!;
    expect(argv).toEqual([
      "-p", "--mcp-config", config,
      "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
      "--permission-mode", "plan", "--permission-prompt-tool", "stdio",
      "--model", "fake-large", "--resume", "earlier-session", "--append-system-prompt=--be brief",
    ]);
    // The servers are in a file of this user while the session runs.
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers });
    expect([statSync(config).mode & 0o777, statSync(path.dirname(config)).mode & 0o777]).toEqual([0o600, 0o700]);
    await session.close();
    expect(existsSync(path.dirname(config))).toBe(false);
  });

  it("passes the MCP servers by full path from a relative temporary folder, and leaves no file when the CLI cannot start", async () => {
    const cli = fakeCli("claude-code");
    const temporary = mkdtempSync(path.join(tmpdir(), "devroll-harness-test-"));
    const options = { mcpServers: { preview: { command: "node" } } };
    vi.stubEnv("TMPDIR", path.relative(process.cwd(), temporary));
    try {
      const { session, reader } = startSession(claudeCode, cli, options);
      await session.send({ text: "hello" });
      await reader.until("turn.completed");
      const config = cli.invocations()[0]!.argv[2]!;
      expect(path.dirname(path.dirname(config))).toBe(temporary);
      expect(existsSync(config)).toBe(true);
      await session.close();
      expect(readdirSync(temporary)).toEqual([]);

      expect(() => startSession(claudeCode, cli, { ...options, cwd: "/no\0folder" })).toThrow();
      expect(readdirSync(temporary)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("ends the session and names the folder when the MCP server settings cannot be deleted", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "devroll-harness-test-"));
    const marker = "test-server-setting";
    const options = { mcpServers: { preview: { command: "node", env: { PREVIEW_NAME: marker } } } };
    const unhandled: unknown[] = [];
    const record = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", record);
    vi.stubEnv("TMPDIR", temporary);
    settingsStay.on = true;
    try {
      const folder = () => path.join(temporary, readdirSync(temporary).find((name) => name.startsWith("devroll-mcp-"))!);
      const expectNamed = (error: string | null) => {
        expect(error).toContain(`The session's MCP server settings are still in ${folder()}`);
        expect(error).toContain("EBUSY");
        expect(error).not.toContain(marker);
        rmSync(path.join(folder(), "servers.json"));
        rmdirSync(folder());
      };

      const closing = startSession(claudeCode, fakeCli("claude-code"), options);
      await closing.session.send({ text: "hello" });
      await closing.reader.until("turn.completed");
      await closing.session.close();
      const closed = await closing.reader.until("session.ended");
      expect(closed.reason).toBe("closed");
      expectNamed(closed.error);

      const crashing = startSession(claudeCode, fakeCli("claude-code", { turns: [[{ crash: { code: 3 } }]] }), options);
      await crashing.session.send({ text: "hello" });
      const crashed = await crashing.reader.until("session.ended");
      expect(crashed.reason).toBe("crashed");
      expect(crashed.error).toMatch(/^Claude Code .*3/);
      expectNamed(crashed.error);
      await crashing.session.closed;

      let failure: Error | undefined;
      try { startSession(claudeCode, fakeCli("claude-code"), { ...options, cwd: "/no\0folder" }); }
      catch (error) { failure = error as Error; }
      expect(failure?.message).toContain((failure?.cause as Error).message);
      expectNamed(failure!.message);

      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      settingsStay.on = false;
      process.off("unhandledRejection", record);
      vi.unstubAllEnvs();
      rmSync(temporary, { recursive: true, force: true });
    }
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
    expect(request).toMatchObject({ turnId, toolName: "Bash", summary: "npm test", input: { command: "npm test" } });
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

describe("permission request ownership", () => {
  const ask = (command: string) => ({ raw: {
    type: "control_request", request_id: "test-request",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } },
  } });
  const marker = { raw: { type: "rate_limit_event", rate_limit_info: { status: "test-marker" } } };
  const unknown = { code: "HARNESSFN_UNKNOWN_APPROVAL" };

  it("preserves the original input, rejects malformed decisions and claims the request before writing", async () => {
    const cli = fakeCli("claude-code", { turns: [[{ tool: { name: "Bash", input: { command: "pwd" }, approval: true } }]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "test request" });
    const { approvalId, input } = await reader.until("approval.requested");
    (input as { command: string }).command = "changed";
    for (const value of [{ behavior: "deny", message: 1 }, { behavior: "allow", updatedInput: {} }, Object.create({ behavior: "allow" })]) {
      await expect(session.respond(approvalId, value)).rejects.toMatchObject({ code: "HARNESSFN_INVALID_OPTION" });
    }
    const first = session.respond(approvalId, { behavior: "allow" });
    await expect(session.respond(approvalId, { behavior: "deny" })).rejects.toMatchObject(unknown);
    await first;
    await reader.until("turn.completed");
    expect(cli.inputs().slice(1)).toEqual([{ type: "control_response", response: {
      subtype: "success", request_id: approvalId, response: { behavior: "allow", updatedInput: { command: "pwd" } },
    } }]);
  });

  it("invalidates conflicting live requests instead of replacing the action behind an id", async () => {
    const cli = fakeCli("claude-code", { turns: [[ask("first"), ask("second"), marker, { hang: {} }]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "test request" });
    const { approvalId } = await reader.until("approval.requested");
    await reader.until("notice");
    await expect(session.respond(approvalId, { behavior: "allow" })).rejects.toMatchObject(unknown);
    expect(reader.of("approval.requested")).toHaveLength(1);
    expect(cli.inputs()).toHaveLength(1);
  });

  it("does not revive a withdrawn request when another turn reuses the id", async () => {
    const cli = fakeCli("claude-code", { turns: [
      [ask("first"), { raw: { type: "control_cancel_request", request_id: "test-request" } }],
      [ask("second"), marker, { hang: {} }],
    ] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "first" });
    const { approvalId } = await reader.until("approval.requested");
    await reader.until("turn.completed");
    await session.send({ text: "second" });
    await reader.until("notice");
    await expect(session.respond(approvalId, { behavior: "allow" })).rejects.toMatchObject(unknown);
    expect(reader.of("approval.resolved")).toMatchObject([{ behavior: "deny", approvalId }]);
  });

  it("retires the request as soon as cancellation starts", async () => {
    const cli = fakeCli("claude-code", { turns: [[ask("test"), { hang: {} }]] });
    const { session, reader } = startSession(claudeCode, cli);
    await session.send({ text: "test request" });
    const { approvalId } = await reader.until("approval.requested");
    const cancelled = session.cancelTurn();
    await expect(session.respond(approvalId, { behavior: "allow" })).rejects.toMatchObject(unknown);
    await cancelled;
  });
});

it("keeps requests with a different session or missing tool input out of the approval queue", async () => {
  const request = { subtype: "can_use_tool", tool_name: "Bash" };
  const cli = fakeCli("claude-code", { turns: [[
    { raw: { type: "control_request", request_id: "test-other", session_id: "test-other-session", request: { ...request, input: {} } } },
    { raw: { type: "control_request", request_id: "test-missing-input", request } },
  ]] });
  const { session, reader } = startSession(claudeCode, cli);
  await session.send({ text: "test request" });
  await reader.until("turn.completed");
  expect(reader.of("approval.requested")).toEqual([]);
});
