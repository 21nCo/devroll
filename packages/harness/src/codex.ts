import { defineAgentAdapter } from "./adapter.js";
import { buildAgentEnvironment } from "./environment.js";
import { HarnessError, errorMessage } from "./errors.js";
import { OPENAI_MARK } from "./marks.js";
import { probeCli } from "./probe.js";
import { DEFAULT_STOP_TIMEOUT_MS, describeExit, spawnAgentProcess, type AgentProcess, type ProcessExit } from "./process.js";
import { assertNoBypassArgs, checkAttachmentPath, checkResumeToken, checkStartOptions } from "./safety.js";
import { SessionCore } from "./session-core.js";
import type { AgentAdapter, AgentCapabilities, AgentDescription, AgentHomeMcp, AgentSession, AgentUsage, AgentUserMessage } from "./types.js";
import { asNumber, asRecord, asString, clip, parseJsonLine, type JsonRecord } from "./values.js";

const HOME_VARIABLE = "CODEX_HOME";
const VERSION_FLOOR = "0.180.0";

const CAPABILITIES: AgentCapabilities = { approvals: false, streamingText: false, sessionMcpServers: false, presetChangeable: false };

const DESCRIPTION: AgentDescription = {
  displayName: "Codex",
  shortName: "Codex",
  home: { variable: HOME_VARIABLE, hint: "The folder Codex keeps its config, MCP servers and sign-in in.", example: "~/.codex-work" },
  executable: "codex",
  commands: { install: "npm install -g @openai/codex", signIn: "codex login", update: "npm install -g @openai/codex@latest" },
  models: [],
  mcp: "home",
  // A resumed thread keeps the sandbox it was started with.
  sessionKeeps: { model: true, permission: false },
  permissions: ["edit", "read-only"],
  versionFloor: VERSION_FLOOR,
  usage: { cachedInInput: true, tokens: "conversation", cost: "turn" },
  mark: OPENAI_MARK,
};

const HOME_MCP: AgentHomeMcp = {
  addArgs: (name, command) => ["mcp", "add", name, "--", ...command],
  listArgs: ["mcp", "list", "--json"],
};

export interface CodexAdapterOptions {
  /** How long the process group gets to exit after SIGTERM before SIGKILL. */
  readonly stopTimeoutMs?: number;
}

type StartOptions = Parameters<AgentAdapter["start"]>[0];

/** Items that are shown as tool calls: the tool's name and a one-line summary of the call. */
const TOOL_ITEMS: Readonly<Record<string, (item: JsonRecord) => { readonly name: string; readonly summary: string }>> = {
  command_execution: (item) => ({ name: "shell", summary: clip(asString(item.command) ?? "") }),
  tool_call: (item) => ({ name: asString(item.tool) ?? "tool", summary: "" }),
  mcp_tool_call: (item) => ({ name: [asString(item.server), asString(item.tool)].filter(Boolean).join(".") || "mcp", summary: "" }),
  file_change: (item) => ({
    name: "file_change",
    summary: clip((Array.isArray(item.changes) ? item.changes : []).map((change) => `${asString(asRecord(change)?.kind) ?? "change"} ${asString(asRecord(change)?.path) ?? ""}`.trim()).join(", ")),
  }),
};

function toolOutcome(item: JsonRecord): { readonly ok: boolean; readonly summary: string } {
  const exitCode = asNumber(item.exit_code);
  const ok = item.status !== "failed" && (exitCode === null || exitCode === 0);
  const output = clip(asString(item.aggregated_output) ?? asString(asRecord(item.error)?.message) ?? "");
  return { ok, summary: output || (exitCode === null ? "" : `exit code ${exitCode}`) };
}

function startSession(options: StartOptions, config: Required<CodexAdapterOptions>): AgentSession {
  const checked = checkStartOptions(options, DESCRIPTION.executable);
  const env = buildAgentEnvironment({ homeVariable: HOME_VARIABLE, home: checked.home, envAllowlist: checked.envAllowlist });
  const core = new SessionCore();
  const live = new Set<AgentProcess>();
  const startedTools = new Set<string>();

  let current: AgentProcess | null = null;
  let threadId = checked.resumeToken;
  let cancelRequested = false;
  /** What the CLI itself said about how the turn ended, if it said anything. */
  let outcome: { readonly status: "completed" | "failed"; readonly usage: AgentUsage | null; readonly error: string | null } | null = null;
  let lastError: string | null = null;
  /** A message from a CLI that does not label final answers: final only if nothing follows it. */
  let heldMessage: { readonly messageId: string; readonly text: string } | null = null;

  const releaseMessage = (final: boolean) => {
    const turnId = core.turnId;
    if (heldMessage && turnId) core.emit({ type: "message.completed", turnId, messageId: heldMessage.messageId, text: heldMessage.text, final });
    heldMessage = null;
  };

  const onItem = (turnId: string, completed: boolean, item: JsonRecord) => {
    const itemId = `${turnId}:${asString(item.id) ?? "item"}`;
    const kind = asString(item.type) ?? "";
    if (kind === "agent_message") {
      if (!completed || typeof item.text !== "string") return;
      releaseMessage(false);
      if (typeof item.phase === "string") core.emit({ type: "message.completed", turnId, messageId: itemId, text: item.text, final: item.phase === "final_answer" });
      else heldMessage = { messageId: itemId, text: item.text };
    } else if (kind === "error") {
      if (completed) core.emit({ type: "notice", turnId, level: "warning", text: clip(asString(item.message) ?? "Codex reported a problem.", 1_000) });
    } else if (Object.hasOwn(TOOL_ITEMS, kind)) {
      if (!startedTools.has(itemId)) {
        startedTools.add(itemId);
        releaseMessage(false);
        core.emit({ type: "tool.started", turnId, toolCallId: itemId, ...TOOL_ITEMS[kind](item) });
      }
      if (completed) core.emit({ type: "tool.completed", turnId, toolCallId: itemId, ...toolOutcome(item) });
    }
  };

  const onLine = (child: AgentProcess, line: string) => {
    const message = parseJsonLine(line);
    if (!message || current !== child) return;
    if (message.type === "thread.started") {
      const id = asString(message.thread_id);
      if (id) {
        threadId = id;
        core.announce(id, checked.model, null);
      }
      return;
    }
    const turnId = core.turnId;
    if (!turnId) return;
    const item = asRecord(message.item);
    if ((message.type === "item.started" || message.type === "item.completed") && item) {
      onItem(turnId, message.type === "item.completed", item);
    } else if (message.type === "turn.completed") {
      const usage = asRecord(message.usage);
      const cached = asNumber(usage?.cached_input_tokens);
      const written = asNumber(usage?.cache_write_input_tokens);
      // These are sums over the conversation's model calls. `codex exec --json` reports neither the size of the
      // conversation now nor the model's window, so `contextTokens` and `contextWindow` stay unset.
      outcome = {
        status: "completed",
        usage: usage ? {
          inputTokens: asNumber(usage.input_tokens) ?? 0,
          outputTokens: asNumber(usage.output_tokens) ?? 0,
          ...(cached === null ? {} : { cachedInputTokens: cached }),
          ...(written === null ? {} : { cacheCreationInputTokens: written }),
        } : null,
        error: null,
      };
    } else if (message.type === "turn.failed") {
      outcome = { status: "failed", usage: null, error: asString(asRecord(message.error)?.message) ?? lastError ?? "Codex could not finish the turn." };
    } else if (message.type === "error") {
      lastError = clip(asString(message.message) ?? "Codex reported an error.", 1_000);
      core.emit({ type: "notice", turnId, level: "warning", text: lastError });
    }
  };

  const onExit = (child: AgentProcess, exit: ProcessExit) => {
    live.delete(child);
    if (current !== child) return;
    current = null;
    if (core.closing) return;
    if (exit.error) {
      core.end("crashed", describeExit("Codex", exit, child.stderrTail()));
    } else if (cancelRequested) {
      core.endTurn("cancelled", null, null);
    } else if (outcome) {
      releaseMessage(outcome.status === "completed");
      core.endTurn(outcome.status, outcome.usage, outcome.error);
    } else if (exit.error === null && exit.signal === null && (lastError !== null || exit.code === 0)) {
      core.endTurn("failed", null, lastError ?? "Codex ended without finishing the turn.");
    } else {
      releaseMessage(false);
      core.end("crashed", describeExit("Codex", exit, child.stderrTail()));
    }
  };

  const args = (message: AgentUserMessage): string[] => {
    // Each image has its own flag and is followed by another flag, so none can swallow the prompt marker.
    const images = (message.attachments ?? []).flatMap((attachment) => ["-i", checkAttachmentPath(attachment.path)]);
    const model = checked.model ? ["-m", checked.model] : [];
    const list = threadId
      // A resumed thread keeps the sandbox it was started with; `resume` takes neither --sandbox nor -C.
      ? ["exec", "resume", ...images, "--json", "--skip-git-repo-check", ...model, checkResumeToken(threadId), "-"]
      : ["exec", ...images, "--json", "--sandbox", checked.permission === "edit" ? "workspace-write" : "read-only", "--skip-git-repo-check", "-C", checked.cwd, ...model, "-"];
    assertNoBypassArgs(list);
    return list;
  };

  const stopAll = async () => {
    const processes = [...live];
    current = null;
    await Promise.all(processes.map((child) => child.stop()));
  };

  if (core.bindSignal(options.signal, stopAll) && options.mcpServers && Object.keys(options.mcpServers).length > 0) {
    core.emit({ type: "notice", turnId: null, level: "warning", text: "Codex reads MCP servers from its home directory; the servers given for this session are not used." });
  }

  return {
    id: core.id,
    capabilities: CAPABILITIES,
    events: core.events,
    closed: core.closed,
    async send(message) {
      if (typeof message?.text !== "string") throw new HarnessError("HARNESSFN_INVALID_OPTION", "A message needs text.");
      const list = args(message);
      // Codex has no flag for extra instructions, so they lead the first message of a new thread.
      const prompt = !threadId && options.appendSystemPrompt ? `${options.appendSystemPrompt}\n\n${message.text}` : message.text;
      const turnId = core.beginTurn();
      cancelRequested = false;
      outcome = null;
      lastError = null;
      heldMessage = null;
      startedTools.clear();
      const child: AgentProcess = spawnAgentProcess({
        command: checked.executable, args: list, cwd: checked.cwd, env, label: "Codex", stopTimeoutMs: config.stopTimeoutMs,
        onLine: (line) => { onLine(child, line); },
      });
      live.add(child);
      current = child;
      void child.exited.then((exit) => { onExit(child, exit); });
      try {
        if (!await child.started) throw (await child.exited).error ?? new Error("it could not be started");
        await child.endInput(prompt);
      } catch (error) {
        await child.stop().catch(() => { /* the exit handler reports it */ });
        await child.exited;
        throw new HarnessError("HARNESSFN_SEND_FAILED", `Codex did not take the message: ${errorMessage(error)}`);
      }
      return turnId;
    },
    async respond() {
      throw new HarnessError("HARNESSFN_APPROVALS_UNSUPPORTED", "Codex does not ask the host for approvals.");
    },
    async cancelTurn() {
      const child = current;
      if (!core.turnId || !child) return;
      cancelRequested = true;
      await child.stop();
      await core.turnSettled();
    },
    close: () => core.close("closed", stopAll),
  };
}

function readStatus(output: { readonly stdout: string; readonly stderr: string }): { signedIn: boolean | null; account: string | null } {
  const text = `${output.stdout}\n${output.stderr}`;
  if (/not logged in/i.test(text)) return { signedIn: false, account: null };
  const method = /logged in using (chatgpt|an api key)/i.exec(text)?.[1]?.toLowerCase();
  if (method) return { signedIn: true, account: method === "chatgpt" ? "ChatGPT" : "API key" };
  return { signedIn: /logged in/i.test(text) ? true : null, account: null };
}

/** An adapter with its own timing. Most callers use `codex`. */
export function createCodexAdapter(options: CodexAdapterOptions = {}): AgentAdapter {
  const config = { stopTimeoutMs: options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS };
  return defineAgentAdapter({
    kind: "codex",
    capabilities: CAPABILITIES,
    description: DESCRIPTION,
    homeMcp: HOME_MCP,
    start: (startOptions) => startSession(startOptions, config),
    probe: (probeOptions) => probeCli({ options: probeOptions, defaultExecutable: DESCRIPTION.executable, homeVariable: HOME_VARIABLE, versionFloor: VERSION_FLOOR, statusArgs: ["login", "status"], readStatus }),
  });
}

/** Codex: one `codex exec` process per turn, resumed by thread id. */
export const codex: AgentAdapter = createCodexAdapter();
