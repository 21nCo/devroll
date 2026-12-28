/**
 * A complete adapter for a CLI that does not exist, as a model for a real one. "Line Agent" (`lineagent`) runs one
 * process per conversation and speaks one JSON object per line:
 *
 *   it prints   { type: "ready", session, model }                 once, when the conversation has a name
 *               { type: "text", id, chunk }                       a piece of an answer
 *               { type: "message", id, text, final }              a whole answer
 *               { type: "tool", id, name, input }                 a tool call starts
 *               { type: "ask", id, call, tool, input }            may it run this tool?
 *               { type: "tool_done", id, ok, output }             a tool call ended
 *               { type: "compacted", before, after }              it summarised the conversation
 *               { type: "warning", text }
 *               { type: "done", status, usage, error }            the turn ended: "ok", "stopped" or "failed"
 *   it reads    { type: "prompt", text, images }
 *               { type: "approve", id, allow }
 *               { type: "stop" }
 *
 * `@devroll/harness/testing` has a stand-in for it: `createFakeAgentCli({ kind: "line-agent" })`.
 */
import { Approvals, unknownApproval } from "./approvals.js";
import {
  asNumber, asRecord, asString, assertNoBypassArgs, buildAgentEnvironment, checkAttachmentPath, checkStartOptions, clip, DEFAULT_STOP_TIMEOUT_MS,
  defineAgentAdapter, describeExit, errorMessage, HarnessError, parseJsonLine, probeCli, SessionCore, spawnAgentProcess, summarizeToolInput,
  type AgentAdapter, type AgentCapabilities, type AgentDescription, type AgentProcess, type AgentSession, type AgentUsage, type JsonRecord,
} from "./kit.js";
import { checkResumeToken } from "./safety.js";

const HOME_VARIABLE = "LINEAGENT_HOME";
const VERSION_FLOOR = "1.2.0";
/** How long the CLI gets to end a turn it was asked to stop before its process is stopped instead. */
const STOP_GRACE_MS = 2_000;

const CAPABILITIES: AgentCapabilities = { approvals: true, streamingText: true, sessionMcpServers: true, presetChangeable: false };

const DESCRIPTION: AgentDescription = {
  displayName: "Line Agent",
  shortName: "Line",
  home: { variable: HOME_VARIABLE, hint: "The folder Line Agent keeps its settings and sign-in in.", example: "~/.lineagent-work" },
  executable: "lineagent",
  commands: { install: "npm install -g lineagent", signIn: "lineagent login", update: "lineagent update" },
  models: [{ id: "line-large", label: "Large" }, { id: "line-small", label: "Small" }],
  mcp: "session",
  sessionKeeps: { model: true, permission: true },
  permissions: ["edit", "read-only"],
  versionFloor: VERSION_FLOOR,
  usage: { cachedInInput: true, tokens: "turn", cost: "turn" },
  mark: { viewBox: "0 0 24 24", path: "M4 6h16v2H4zM4 11h10v2H4zM4 16h16v2H4z" },
};

type StartOptions = Parameters<AgentAdapter["start"]>[0];

function readUsage(usage: JsonRecord | null): AgentUsage | null {
  if (!usage) return null;
  const context = asNumber(usage.context);
  const window = asNumber(usage.window);
  return {
    inputTokens: asNumber(usage.input) ?? 0,
    outputTokens: asNumber(usage.output) ?? 0,
    ...(context === null ? {} : { contextTokens: context }),
    ...(window === null ? {} : { contextWindow: window }),
  };
}

function start(options: StartOptions): AgentSession {
  // Throws on anything invalid or unsafe before a process exists.
  const checked = checkStartOptions(options, DESCRIPTION.executable);
  const env = buildAgentEnvironment({ homeVariable: HOME_VARIABLE, home: checked.home, envAllowlist: checked.envAllowlist });
  const core = new SessionCore();
  /** Requests waiting for the host's answer, by the id the CLI gave them. */
  const approvals = new Approvals();
  let child: AgentProcess | null = null;
  let resume = checked.resumeToken;
  let stopRequested = false;

  const args = (): string[] => {
    const list = ["run", "--json"];
    if (checked.permission === "read-only") list.push("--read-only");
    if (checked.model) list.push("--model", checked.model);
    if (resume) list.push("--resume", checkResumeToken(resume));
    // An adapter for a real CLI passes a private file when the `env` of a server holds a token.
    if (options.mcpServers && Object.keys(options.mcpServers).length > 0) list.push("--mcp", JSON.stringify(options.mcpServers));
    assertNoBypassArgs(list);
    // Free text is joined to its flag, so it can never be read as an option of its own.
    if (options.appendSystemPrompt) list.push(`--instructions=${options.appendSystemPrompt}`);
    return list;
  };

  const onLine = (line: string) => {
    // Unknown output is ignored: a newer CLI may print lines this adapter does not know.
    const message = parseJsonLine(line);
    if (!message) return;
    if (message.type === "ready") {
      const id = asString(message.session);
      if (id) {
        resume = id;
        core.announce(id, asString(message.model), null);
      }
      return;
    }
    const turnId = core.turnId;
    if (!turnId) return;
    const id = asString(message.id) ?? "item";
    switch (message.type) {
      case "text":
        core.emit({ type: "message.delta", turnId, messageId: id, text: asString(message.chunk) ?? "" });
        break;
      case "message":
        core.emit({ type: "message.completed", turnId, messageId: id, text: asString(message.text) ?? "", final: message.final === true });
        break;
      case "tool":
        core.emit({ type: "tool.started", turnId, toolCallId: id, name: asString(message.name) ?? "tool", summary: summarizeToolInput(message.input) });
        break;
      case "tool_done":
        core.emit({ type: "tool.completed", turnId, toolCallId: id, ok: message.ok === true, summary: clip(asString(message.output) ?? "") });
        break;
      case "ask":
        if (stopRequested || typeof message.id !== "string" || !approvals.register(id)) return;
        approvals.open(id, turnId, message.input);
        core.emit({ type: "approval.requested", turnId, approvalId: id, toolName: asString(message.tool) ?? "tool", summary: summarizeToolInput(message.input), input: message.input });
        break;
      case "compacted":
        core.emit({ type: "context.compacted", turnId, trigger: null, preTokens: asNumber(message.before), postTokens: asNumber(message.after) });
        break;
      case "warning":
        core.emit({ type: "notice", turnId, level: "warning", text: clip(asString(message.text) ?? "", 1_000) });
        break;
      case "done": {
        approvals.clear();
        const usage = readUsage(asRecord(message.usage));
        if (stopRequested || message.status === "stopped") core.endTurn("cancelled", usage, null);
        else if (message.status === "ok") core.endTurn("completed", usage, null);
        else core.endTurn("failed", usage, asString(message.error) ?? "Line Agent could not finish the turn.");
        break;
      }
      default:
        break;
    }
  };

  const spawn = (): AgentProcess => {
    const started: AgentProcess = spawnAgentProcess({
      command: checked.executable, args: args(), cwd: checked.cwd, env, label: "Line Agent", stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, onLine: (line) => { if (child === started) onLine(line); },
    });
    child = started;
    void started.exited.then((exit) => {
      // A process this session stopped itself is not a crash.
      if (child !== started) return;
      child = null;
      approvals.clear();
      if (!core.closing) core.end("crashed", describeExit("Line Agent", exit, started.stderrTail()));
    });
    return started;
  };

  const stopAll = async () => {
    const running = child;
    child = null;
    await running?.stop();
  };

  const write = (target: AgentProcess, value: unknown) => target.write(`${JSON.stringify(value)}\n`);

  if (core.bindSignal(options.signal, stopAll)) spawn();

  return {
    id: core.id,
    capabilities: CAPABILITIES,
    events: core.events,
    closed: core.closed,
    async send(message) {
      if (typeof message?.text !== "string") throw new HarnessError("HARNESSFN_INVALID_OPTION", "A message needs text.");
      const images = (message.attachments ?? []).map((attachment) => checkAttachmentPath(attachment.path));
      const turnId = core.beginTurn();
      approvals.clear();
      stopRequested = false;
      try {
        // After a forced stop there is no process: the next one resumes the conversation by its token.
        const target = child ?? spawn();
        if (!await target.started) throw (await target.exited).error ?? new Error("it could not be started");
        await write(target, { type: "prompt", text: message.text, images });
      } catch (error) {
        core.endTurn("failed", null, errorMessage(error));
        throw new HarnessError("HARNESSFN_SEND_FAILED", `Line Agent did not take the message: ${errorMessage(error)}`);
      }
      return turnId;
    },
    async respond(approvalId, decision) {
      const target = child;
      const turnId = core.turnId;
      if (!target || !turnId || stopRequested || core.closing) throw unknownApproval();
      const { answer } = approvals.take(approvalId, turnId, decision);
      await write(target, { type: "approve", id: approvalId, allow: answer.behavior === "allow" });
      core.emit({ type: "approval.resolved", turnId, approvalId, behavior: answer.behavior });
    },
    async cancelTurn() {
      const target = child;
      if (!core.turnId || !target) return;
      stopRequested = true;
      approvals.clear();
      await write(target, { type: "stop" }).catch(() => { /* the process is going away */ });
      const grace = setTimeout(() => {
        if (child !== target || !core.turnId) return;
        child = null;
        void target.stop().then(() => { core.endTurn("cancelled", null, null); }, (error: unknown) => { core.end("crashed", errorMessage(error)); });
      }, STOP_GRACE_MS);
      await core.turnSettled();
      clearTimeout(grace);
    },
    close: () => core.close("closed", stopAll),
  };
}

function readStatus(output: { readonly stdout: string }): { signedIn: boolean | null; account: string | null } {
  const status = parseJsonLine(output.stdout.trim());
  if (typeof status?.signedIn !== "boolean") return { signedIn: null, account: null };
  return { signedIn: status.signedIn, account: status.signedIn ? asString(status.account) : null };
}

/** The example adapter. It is also the default export, which is what a host that loads adapters by path reads. */
export const lineAgent: AgentAdapter = defineAgentAdapter({
  kind: "line-agent",
  capabilities: CAPABILITIES,
  description: DESCRIPTION,
  start,
  probe: (options) => probeCli({ options, defaultExecutable: DESCRIPTION.executable, homeVariable: HOME_VARIABLE, versionFloor: VERSION_FLOOR, statusArgs: ["whoami"], readStatus }),
});

export default lineAgent;
