import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { defineAgentAdapter } from "./adapter.js";
import { Approvals, unknownApproval } from "./approvals.js";
import { buildAgentEnvironment } from "./environment.js";
import { HarnessError, errorMessage } from "./errors.js";
import { CLAUDE_MARK } from "./marks.js";
import { probeCli } from "./probe.js";
import { DEFAULT_STOP_TIMEOUT_MS, describeExit, spawnAgentProcess, type AgentProcess, type ProcessExit } from "./process.js";
import { assertNoBypassArgs, checkAttachmentPath, checkResumeToken, checkStartOptions } from "./safety.js";
import { SessionCore } from "./session-core.js";
import type { AgentAdapter, AgentCapabilities, AgentDescription, AgentSession, AgentUsage, AgentUserMessage, ApprovalDecision } from "./types.js";
import { asNumber, asRecord, asString, clip, contentText, parseJsonLine, summarizeToolInput, type JsonRecord } from "./values.js";

const HOME_VARIABLE = "CLAUDE_CONFIG_DIR";
const VERSION_FLOOR = "2.1.314";
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const CAPABILITIES: AgentCapabilities = { approvals: true, streamingText: true, sessionMcpServers: true, presetChangeable: false };

const DESCRIPTION: AgentDescription = {
  displayName: "Claude Code",
  shortName: "Claude",
  home: { variable: HOME_VARIABLE, hint: "The folder Claude Code keeps its settings and sign-in in.", example: "~/.claude-work" },
  executable: "claude",
  commands: { install: "npm install -g @anthropic-ai/claude-code", signIn: "claude /login", update: "claude update" },
  models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }, { id: "haiku", label: "Haiku" }],
  mcp: "session",
  // A resumed conversation takes the model and permission mode of the process that resumes it.
  sessionKeeps: { model: true, permission: true },
  permissions: ["edit", "read-only"],
  versionFloor: VERSION_FLOOR,
  usage: { cachedInInput: false, tokens: "turn", cost: "process" },
  mark: CLAUDE_MARK,
};

/** Every input token of one model call, cached ones included: the size of the conversation at that call. */
function callInputTokens(usage: JsonRecord | null): number | null {
  if (!usage) return null;
  const parts = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(asNumber);
  const total = parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
  return parts.every((part) => part === null) || total <= 0 ? null : total;
}

/** The context window the result line reports for `model`, or for the only model it lists. */
function reportedContextWindow(modelUsage: unknown, model: string | null): number | null {
  const windows = Object.entries(asRecord(modelUsage) ?? {})
    .map(([name, figures]) => [name, asNumber(asRecord(figures)?.contextWindow)] as const)
    .filter((entry): entry is readonly [string, number] => entry[1] !== null && entry[1] > 0);
  const named = model === null ? undefined : windows.find(([name]) => name === model) ?? windows.find(([name]) => model.startsWith(name) || name.startsWith(model));
  return (named ?? (windows.length === 1 ? windows[0] : undefined))?.[1] ?? null;
}

export interface ClaudeCodeAdapterOptions {
  /** How long an interrupted turn may take to end before the child is stopped and resumed on the next send. */
  readonly interruptGraceMs?: number;
  /** How long the child group gets to exit after SIGTERM before SIGKILL. */
  readonly stopTimeoutMs?: number;
}

type StartOptions = Parameters<AgentAdapter["start"]>[0];

function startSession(options: StartOptions, config: Required<ClaudeCodeAdapterOptions>): AgentSession {
  const checked = checkStartOptions(options, DESCRIPTION.executable);
  const env = buildAgentEnvironment({ homeVariable: HOME_VARIABLE, home: checked.home, envAllowlist: checked.envAllowlist });
  const core = new SessionCore();
  const live = new Set<AgentProcess>();
  /** Pending permission prompts: request id to the tool input the CLI asked about. */
  const approvals = new Approvals();
  const startedTools = new Set<string>();
  /** Streamed text blocks waiting for their whole message, by the API message they belong to. */
  const streamed = new Map<string, string[]>();
  const openBlocks = new Map<number, string>();

  let current: AgentProcess | null = null;
  let sessionId = checked.resumeToken;
  let cancelRequested = false;
  let graceTimer: NodeJS.Timeout | null = null;
  let streamMessageId: string | null = null;
  let unstreamedTexts = 0;
  /** The turn's newest model call: how much it read, and the model that answered. */
  let lastCall: { readonly inputTokens: number; readonly model: string | null } | null = null;
  /** The newest whole message. Whether it is the turn's final answer is known only once the turn goes on or ends. */
  let heldMessage: { readonly messageId: string; readonly text: string } | null = null;

  /** The MCP servers are passed in a file that only this user can read. It is deleted when the session ends or cannot start. */
  let mcpConfig: string | null = null;
  let mcpDirectory: string | null = null;
  const removeMcpConfig = () => {
    if (mcpDirectory === null) return;
    try { rmSync(mcpDirectory, { recursive: true, force: true }); }
    catch (error) { throw new Error(`The session's MCP server settings are still in ${mcpDirectory}, which could not be deleted (${errorMessage(error)}). Delete that folder yourself.`, { cause: error }); }
  };
  const mcpConfigFile = (): string => {
    if (mcpConfig !== null) return mcpConfig;
    // The CLI runs in the session's folder, so a relative temporary folder is resolved here.
    mcpDirectory = mkdtempSync(path.resolve(tmpdir(), "devroll-mcp-"));
    core.beforeEnd(removeMcpConfig);
    const file = path.join(mcpDirectory, "servers.json");
    writeFileSync(file, JSON.stringify({ mcpServers: options.mcpServers }), { mode: 0o600, flag: "wx" });
    return mcpConfig = file;
  };

  const args = (): string[] => {
    const list = ["-p"];
    if (options.mcpServers && Object.keys(options.mcpServers).length > 0) list.push("--mcp-config", mcpConfigFile());
    list.push(
      "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
      "--permission-mode", checked.permission === "edit" ? "acceptEdits" : "plan",
      "--permission-prompt-tool", "stdio",
    );
    if (checked.model) list.push("--model", checked.model);
    if (sessionId) list.push("--resume", checkResumeToken(sessionId));
    assertNoBypassArgs(list);
    // Free text, joined to its flag so it can never be read as an option of its own.
    if (options.appendSystemPrompt) list.push(`--append-system-prompt=${options.appendSystemPrompt}`);
    return list;
  };

  const clearGrace = () => {
    if (graceTimer) clearTimeout(graceTimer);
    graceTimer = null;
  };

  const resetTurnState = () => {
    clearGrace();
    approvals.clear();
    startedTools.clear();
    streamed.clear();
    openBlocks.clear();
    streamMessageId = null;
    heldMessage = null;
  };

  const releaseMessage = (final: boolean) => {
    const turnId = core.turnId;
    if (heldMessage && turnId) core.emit({ type: "message.completed", turnId, messageId: heldMessage.messageId, text: heldMessage.text, final });
    heldMessage = null;
  };

  const startTool = (turnId: string, toolCallId: string, name: string, input: unknown) => {
    if (startedTools.has(toolCallId)) return;
    startedTools.add(toolCallId);
    releaseMessage(false);
    core.emit({ type: "tool.started", turnId, toolCallId, name, summary: summarizeToolInput(input) });
  };

  const send = (child: AgentProcess, value: unknown) => child.write(`${JSON.stringify(value)}\n`);

  const onStreamEvent = (turnId: string, event: JsonRecord) => {
    const index = asNumber(event.index) ?? 0;
    if (event.type === "message_start") {
      releaseMessage(false);
      openBlocks.clear();
      streamMessageId = asString(asRecord(event.message)?.id);
    } else if (event.type === "content_block_start" && asRecord(event.content_block)?.type === "text" && streamMessageId) {
      const messageId = `${streamMessageId}:${index}`;
      openBlocks.set(index, messageId);
      streamed.set(streamMessageId, [...(streamed.get(streamMessageId) ?? []), messageId]);
      const text = asString(asRecord(event.content_block)?.text);
      if (text) core.emit({ type: "message.delta", turnId, messageId, text });
    } else if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      const messageId = openBlocks.get(index);
      const text = delta?.type === "text_delta" ? asString(delta.text) : null;
      if (messageId && text) core.emit({ type: "message.delta", turnId, messageId, text });
    }
  };

  const onAssistant = (turnId: string, message: JsonRecord) => {
    const apiMessageId = asString(message.id) ?? "message";
    const read = callInputTokens(asRecord(message.usage));
    if (read !== null) lastCall = { inputTokens: read, model: asString(message.model) };
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const record = asRecord(block);
      if (record?.type === "text" && typeof record.text === "string") {
        releaseMessage(false);
        const messageId = streamed.get(apiMessageId)?.shift() ?? `${apiMessageId}:whole-${unstreamedTexts += 1}`;
        heldMessage = { messageId, text: record.text };
      } else if (record?.type === "tool_use" && typeof record.id === "string") {
        startTool(turnId, record.id, asString(record.name) ?? "tool", record.input);
      }
    }
  };

  const onToolResults = (turnId: string, message: JsonRecord) => {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const record = asRecord(block);
      if (record?.type !== "tool_result" || typeof record.tool_use_id !== "string") continue;
      releaseMessage(false);
      core.emit({ type: "tool.completed", turnId, toolCallId: record.tool_use_id, ok: record.is_error !== true, summary: clip(contentText(record.content)) });
    }
  };

  const onControlRequest = (child: AgentProcess, message: JsonRecord) => {
    const requestId = asString(message.request_id);
    const request = asRecord(message.request);
    if (!requestId || !approvals.register(requestId) || !request) return;
    const turnId = core.turnId;
    if (request.subtype !== "can_use_tool" || !turnId || cancelRequested) {
      // Answer anything else at once, so the CLI is never left waiting for a host that will not reply.
      const response = request.subtype === "can_use_tool"
        ? { subtype: "success", request_id: requestId, response: { behavior: "deny", message: "No turn is running." } }
        : { subtype: "error", request_id: requestId, error: "This host does not handle that request." };
      void send(child, { type: "control_response", response }).catch(() => { /* the child is going away */ });
      return;
    }
    const toolName = asString(request.tool_name);
    if (!toolName?.trim() || !asRecord(request.input) ||
        (message.session_id !== undefined && message.session_id !== sessionId)) return;
    const toolCallId = asString(request.tool_use_id);
    if (toolCallId) startTool(turnId, toolCallId, toolName, request.input);
    approvals.open(requestId, turnId, request.input);
    // The summary is what the tool would do (its command or path), never the description the model wrote for it.
    core.emit({ type: "approval.requested", turnId, approvalId: requestId, toolName, summary: summarizeToolInput(request.input) || clip(asString(request.description) ?? ""), input: request.input });
  };

  const onResult = (message: JsonRecord) => {
    releaseMessage(message.is_error !== true && !cancelRequested);
    const usageRecord = asRecord(message.usage);
    const cached = asNumber(usageRecord?.cache_read_input_tokens);
    const created = asNumber(usageRecord?.cache_creation_input_tokens);
    const cost = asNumber(message.total_cost_usd);
    // The result adds a turn's model calls up. The conversation's size is what the last call alone read.
    const iterations = Array.isArray(usageRecord?.iterations) ? usageRecord.iterations : [];
    const context = lastCall?.inputTokens ?? callInputTokens(asRecord(iterations.at(-1)));
    const window = reportedContextWindow(message.modelUsage, lastCall?.model ?? null);
    const usage: AgentUsage | null = usageRecord ? {
      inputTokens: asNumber(usageRecord.input_tokens) ?? 0,
      outputTokens: asNumber(usageRecord.output_tokens) ?? 0,
      ...(cached === null ? {} : { cachedInputTokens: cached }),
      ...(created === null ? {} : { cacheCreationInputTokens: created }),
      ...(cost === null ? {} : { costUsd: cost }),
      ...(context === null ? {} : { contextTokens: context }),
      ...(window === null ? {} : { contextWindow: window }),
    } : null;
    const failed = message.is_error === true;
    const wasCancelled = cancelRequested;
    resetTurnState();
    if (wasCancelled) core.endTurn("cancelled", usage, null);
    else core.endTurn(failed ? "failed" : "completed", usage, failed ? asString(message.result) || `Claude Code ended the turn with ${asString(message.subtype) ?? "an error"}.` : null);
  };

  /** `system`/`compact_boundary`: the conversation so far was replaced by a summary. */
  const onCompactBoundary = (message: JsonRecord) => {
    const metadata = asRecord(message.compact_metadata) ?? asRecord(message.compactMetadata);
    const trigger = asString(metadata?.trigger);
    const postTokens = asNumber(metadata?.post_tokens) ?? asNumber(metadata?.postTokens);
    // What was read before the summary no longer says how large the conversation is.
    lastCall = postTokens !== null && postTokens > 0 ? { inputTokens: postTokens, model: lastCall?.model ?? null } : null;
    core.emit({
      type: "context.compacted",
      turnId: core.turnId,
      trigger: trigger === "auto" || trigger === "manual" ? trigger : null,
      preTokens: asNumber(metadata?.pre_tokens) ?? asNumber(metadata?.preTokens),
      postTokens,
    });
  };

  const onLine = (child: AgentProcess, line: string) => {
    const message = parseJsonLine(line);
    if (!message || current !== child) return;
    if (message.type === "system") {
      const id = message.subtype === "init" ? asString(message.session_id) : null;
      if (id) {
        sessionId = id;
        core.announce(id, asString(message.model), asString(message.claude_code_version));
      } else if (message.subtype === "compact_boundary") {
        onCompactBoundary(message);
      }
      return;
    }
    if (message.type === "control_request") { onControlRequest(child, message); return; }
    const turnId = core.turnId;
    if (!turnId) return;
    if (message.type === "control_cancel_request") {
      const requestId = asString(message.request_id);
      if (requestId && approvals.cancel(requestId)) core.emit({ type: "approval.resolved", turnId, approvalId: requestId, behavior: "deny" });
    } else if (message.type === "result") {
      onResult(message);
    } else if (message.type === "rate_limit_event") {
      const status = asString(asRecord(message.rate_limit_info)?.status);
      if (status && status !== "allowed") core.emit({ type: "notice", turnId, level: "warning", text: `Rate limit status: ${clip(status, 80)}` });
    } else if (message.parent_tool_use_id === null || message.parent_tool_use_id === undefined) {
      // Output of sub-agents carries a parent tool id and is left out: the parent's tool result reports it.
      const body = asRecord(message.type === "stream_event" ? message.event : message.message);
      if (!body) return;
      if (message.type === "stream_event") onStreamEvent(turnId, body);
      else if (message.type === "assistant") onAssistant(turnId, body);
      else if (message.type === "user") onToolResults(turnId, body);
    }
  };

  const onExit = (child: AgentProcess, exit: ProcessExit) => {
    live.delete(child);
    if (current !== child) return;
    current = null;
    releaseMessage(false);
    resetTurnState();
    if (!core.closing) core.end("crashed", describeExit("Claude Code", exit, child.stderrTail()));
  };

  const spawn = (): AgentProcess => {
    const child: AgentProcess = spawnAgentProcess({
      command: checked.executable, args: args(), cwd: checked.cwd, env, label: "Claude Code", stopTimeoutMs: config.stopTimeoutMs,
      onLine: (line) => { onLine(child, line); },
    });
    live.add(child);
    current = child;
    void child.exited.then((exit) => { onExit(child, exit); });
    return child;
  };

  const content = async (message: AgentUserMessage): Promise<unknown> => {
    if (typeof message?.text !== "string") throw new HarnessError("HARNESSFN_INVALID_OPTION", "A message needs text.");
    if (!message.attachments?.length) return message.text;
    const images = await Promise.all(message.attachments.map(async (attachment) => {
      if (attachment.mediaType !== "image/png" && attachment.mediaType !== "image/jpeg") throw new HarnessError("HARNESSFN_INVALID_OPTION", "Attachments must be PNG or JPEG images.");
      const bytes = await readFile(checkAttachmentPath(attachment.path));
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new HarnessError("HARNESSFN_INVALID_OPTION", "An attachment is larger than 10 MB.");
      return { type: "image", source: { type: "base64", media_type: attachment.mediaType, data: bytes.toString("base64") } };
    }));
    return [{ type: "text", text: message.text }, ...images];
  };

  /** The interrupt was not honoured in time: stop the child. The next send resumes the conversation in a new one. */
  const forceCancel = async (child: AgentProcess) => {
    if (current !== child || !core.turnId || core.closing) return;
    current = null;
    try { await child.stop(); }
    catch (error) { core.end("crashed", errorMessage(error)); return; }
    resetTurnState();
    core.endTurn("cancelled", null, null);
  };

  const stopAll = async () => {
    clearGrace();
    const processes = [...live];
    current = null;
    await Promise.all(processes.map((child) => child.stop()));
  };

  if (core.bindSignal(options.signal, stopAll)) {
    try {
      spawn();
    } catch (error) {
      let failure = error;
      try { removeMcpConfig(); }
      catch (leftover) { failure = new Error(`${errorMessage(error)} ${errorMessage(leftover)}`, { cause: error }); }
      throw failure;
    }
  }

  return {
    id: core.id,
    capabilities: CAPABILITIES,
    events: core.events,
    closed: core.closed,
    async send(message) {
      const turnId = core.beginTurn();
      approvals.clear();
      cancelRequested = false;
      lastCall = null;
      try {
        const body = await content(message);
        if (core.ended || core.closing) throw new HarnessError("HARNESSFN_SESSION_CLOSED", "The agent session has ended.");
        const child = current ?? spawn();
        if (!await child.started) throw (await child.exited).error ?? new Error("it could not be started");
        await send(child, { type: "user", message: { role: "user", content: body } });
      } catch (error) {
        core.endTurn("failed", null, errorMessage(error));
        throw error instanceof HarnessError ? error : new HarnessError("HARNESSFN_SEND_FAILED", `Claude Code did not take the message: ${errorMessage(error)}`);
      }
      return turnId;
    },
    async respond(approvalId: string, decision: ApprovalDecision) {
      const child = current;
      const turnId = core.turnId;
      if (!child || !turnId || cancelRequested || core.closing) throw unknownApproval();
      const { answer, input } = approvals.take(approvalId, turnId, decision);
      const response = answer.behavior === "allow"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: answer.message || "The user denied this action." };
      await send(child, { type: "control_response", response: { subtype: "success", request_id: approvalId, response } });
      core.emit({ type: "approval.resolved", turnId, approvalId, behavior: answer.behavior });
    },
    async cancelTurn() {
      const child = current;
      if (!core.turnId || !child) return;
      if (!cancelRequested) {
        cancelRequested = true;
        approvals.clear();
        const interrupted = await send(child, { type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } }).then(() => true, () => false);
        if (core.turnId && current === child) graceTimer = setTimeout(() => { void forceCancel(child); }, interrupted ? config.interruptGraceMs : 0);
      }
      await core.turnSettled();
    },
    close: () => core.close("closed", stopAll),
  };
}

function readStatus(output: { readonly stdout: string }): { signedIn: boolean | null; account: string | null } {
  const start = output.stdout.indexOf("{");
  const status = start < 0 ? null : parseJsonLine(output.stdout.slice(start));
  if (!status || typeof status.loggedIn !== "boolean") return { signedIn: null, account: null };
  return { signedIn: status.loggedIn, account: status.loggedIn ? asString(status.email) ?? asString(status.orgName) : null };
}

/** An adapter with its own timing. Most callers use `claudeCode`. */
export function createClaudeCodeAdapter(options: ClaudeCodeAdapterOptions = {}): AgentAdapter {
  const config = { interruptGraceMs: options.interruptGraceMs ?? 5_000, stopTimeoutMs: options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS };
  return defineAgentAdapter({
    kind: "claude-code",
    capabilities: CAPABILITIES,
    description: DESCRIPTION,
    start: (startOptions) => startSession(startOptions, config),
    probe: (probeOptions) => probeCli({ options: probeOptions, defaultExecutable: DESCRIPTION.executable, homeVariable: HOME_VARIABLE, versionFloor: VERSION_FLOOR, statusArgs: ["auth", "status"], readStatus }),
  });
}

/** Claude Code: one long-lived child for the whole session. */
export const claudeCode: AgentAdapter = createClaudeCodeAdapter();
