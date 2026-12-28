import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { agentAdapterProblems } from "./adapter.js";
import type { AgentAdapter, AgentEvent, AgentKind, AgentSession } from "./types.js";

/** One thing the fake CLI does during a turn. */
export type FakeAgentStep =
  /** An assistant message. Claude Code streams `deltas` (default: the whole text at once). The last message of a turn is the final answer unless `final` says otherwise. */
  | { readonly text: string; readonly deltas?: readonly string[]; readonly final?: boolean }
  /** A tool call and its result. With `approval`, Claude Code first asks the host and reports a denial as a failed result. */
  | { readonly tool: { readonly name: string; readonly input?: Readonly<Record<string, unknown>>; readonly description?: string; readonly result?: string; readonly isError?: boolean; readonly approval?: boolean } }
  /** A warning from the CLI (Codex and the example CLI). */
  | { readonly notice: string }
  /** Any JSON value, printed as one line. */
  | { readonly raw: unknown }
  /** Any text, printed as one line. */
  | { readonly line: string }
  /** The turn ends as failed with this message. */
  | { readonly fail: string }
  /** The process exits at once without finishing the turn. */
  | { readonly crash: { readonly code?: number; readonly stderr?: string } }
  /** The turn never finishes by itself. With `child`, a child process is started first, in the same process group. */
  | { readonly hang: { readonly child?: boolean } };

export interface FakeAgentScript {
  /** Steps of each turn, in order. A turn past the end answers with the text "ok". */
  readonly turns?: readonly (readonly FakeAgentStep[])[];
  /** What `--version` prints. */
  readonly version?: string;
  readonly signedIn?: boolean;
  readonly account?: string;
  /** Session or thread id reported by a conversation that is not resumed. */
  readonly sessionId?: string;
  /** Claude Code only: do not react to an interrupt request. */
  readonly ignoreInterrupt?: boolean;
  /** Keep running after SIGTERM, so only SIGKILL stops it. */
  readonly ignoreSigterm?: boolean;
}

export interface FakeAgentInvocation {
  readonly pid: number;
  /** Arguments the CLI was started with. */
  readonly argv: readonly string[];
  /** The whole environment the CLI saw. */
  readonly env: Readonly<Record<string, string>>;
}

/** A stand-in for a CLI this package has no stand-in for: its executable name and the program that plays a script. */
export interface FakeAgentProtocol {
  /** File name of the executable, such as `myagent`. */
  readonly executable: string;
  /** What `--version` prints unless the script says otherwise. */
  readonly version: string;
  /**
   * CommonJS source run after the shared helpers, which are in scope: `argv` (the arguments), `config` (the script,
   * with `turns`, `signedIn`, `account`, `sessionId`, `ignoreInterrupt`), `out(value)` (print one JSON line),
   * `flag(name)` (the value after a flag), `nextTurn()` (`{ index, steps }` of the next scripted turn),
   * `isFinal(steps, step)`, `commonStep(step)` (handles `raw`, `line`, `crash` and the child of `hang`; true when
   * done), `append("inputs.jsonl", value)` (record what was read) and Node's `fs`, `path`, `readline`.
   * `--version` is answered before this runs.
   */
  readonly source: string;
}

export interface FakeAgentCli {
  /** Pass as the `executable` option of a session or probe. */
  readonly executable: string;
  readonly directory: string;
  /** Every start of the CLI so far, oldest first. */
  invocations(): FakeAgentInvocation[];
  /** What the CLI read on its input: parsed JSON lines for Claude Code, `{ prompt }` per turn for Codex. */
  inputs(): unknown[];
  /** Process ids of the children started by `hang` steps. */
  children(): number[];
  cleanup(): void;
}

const FAKE_PRELUDE = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const dir = process.argv[2];
const argv = process.argv.slice(3);
const config = JSON.parse(fs.readFileSync(path.join(dir, "script.json"), "utf8"));
const append = (file, value) => fs.appendFileSync(path.join(dir, file), JSON.stringify(value) + "\n");
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const flag = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const nextTurn = () => {
  const file = path.join(dir, "turns");
  let taken = 0;
  try { taken = Number(fs.readFileSync(file, "utf8")) || 0; } catch {}
  fs.writeFileSync(file, String(taken + 1));
  return { index: taken, steps: config.turns[taken] || [{ text: "ok" }] };
};
const isFinal = (steps, step) => step.final === undefined ? steps.filter((other) => other.text !== undefined).pop() === step : step.final;
const startChild = () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  append("children.jsonl", child.pid);
};
// Steps both CLIs share. Returns true when the step was handled.
const commonStep = (step) => {
  if (step.raw !== undefined) { out(step.raw); return true; }
  if (step.line !== undefined) { process.stdout.write(step.line + "\n"); return true; }
  if (step.crash) {
    process.stderr.write((step.crash.stderr || "fake agent crashed") + "\n");
    process.exit(step.crash.code === undefined ? 1 : step.crash.code);
  }
  if (step.hang && step.hang.child) startChild();
  return false;
};

if (config.ignoreSigterm) process.on("SIGTERM", () => {});
append("invocations.jsonl", { pid: process.pid, argv, env: process.env });

if (argv[0] === "--version") {
  process.stdout.write(config.version + "\n");
  process.exit(0);
}

`;

const CLAUDE_SOURCE = String.raw`
function runClaude() {
  if (argv[0] === "auth") {
    const status = config.signedIn ? { loggedIn: true, authMethod: "claude.ai", email: config.account } : { loggedIn: false, authMethod: "none" };
    process.stdout.write(JSON.stringify(status, null, 2) + "\n");
    process.exit(config.signedIn ? 0 : 1);
  }
  const sessionId = flag("--resume") || config.sessionId;
  const model = flag("--model") || "fake-model";
  const waiting = new Map();
  let interrupted = false;
  let wake = null;
  let counter = 0;
  const untilInterrupted = () => new Promise((resolve) => { wake = resolve; });
  const stream = (event) => out({ type: "stream_event", event, session_id: sessionId, parent_tool_use_id: null });
  // Each model call reports what it read; the result adds the calls up and names the model's window.
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 };
  const assistant = (id, block) => out({ type: "assistant", message: { id, model, role: "assistant", content: [block], usage }, session_id: sessionId, parent_tool_use_id: null });
  const result = (fields) => out({ type: "result", session_id: sessionId, total_cost_usd: 0.01, usage, modelUsage: { [model]: { contextWindow: 200000 } }, ...fields });

  const runStep = async (turn, steps, step) => {
    if (commonStep(step)) return;
    if (step.hang) { await untilInterrupted(); return; }
    counter += 1;
    const id = "msg_" + turn + "_" + counter;
    stream({ type: "message_start", message: { id, model, role: "assistant", content: [] } });
    if (step.text !== undefined) {
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (const piece of step.deltas || [step.text]) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } });
      assistant(id, { type: "text", text: step.text });
      stream({ type: "content_block_stop", index: 0 });
      stream({ type: "message_delta", delta: { stop_reason: isFinal(steps, step) ? "end_turn" : "tool_use" } });
      stream({ type: "message_stop" });
    } else if (step.tool) {
      const toolId = "toolu_" + turn + "_" + counter;
      const input = step.tool.input || {};
      stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name: step.tool.name, input: {} } });
      assistant(id, { type: "tool_use", id: toolId, name: step.tool.name, input });
      stream({ type: "content_block_stop", index: 0 });
      stream({ type: "message_delta", delta: { stop_reason: "tool_use" } });
      stream({ type: "message_stop" });
      let outcome = { content: step.tool.result === undefined ? "done" : step.tool.result, failed: step.tool.isError === true };
      if (step.tool.approval) {
        const requestId = "req_" + turn + "_" + counter;
        out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: step.tool.name, input, description: step.tool.description, tool_use_id: toolId } });
        const answer = await Promise.race([new Promise((resolve) => { waiting.set(requestId, resolve); }), untilInterrupted()]);
        if (interrupted) return;
        if (answer.behavior !== "allow") outcome = { content: answer.message || "denied", failed: true };
      }
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: outcome.content, ...(outcome.failed ? { is_error: true } : {}) }] }, session_id: sessionId, parent_tool_use_id: null });
    }
  };

  const runTurn = async () => {
    const { index, steps } = nextTurn();
    interrupted = false;
    out({ type: "system", subtype: "init", session_id: sessionId, model, cwd: process.cwd(), tools: [], permissionMode: flag("--permission-mode"), claude_code_version: config.version.split(" ")[0] });
    out({ type: "system", subtype: "status", status: "requesting", session_id: sessionId });
    for (const step of steps) {
      if (step.fail !== undefined) { result({ subtype: "error_during_execution", is_error: true, result: step.fail }); return; }
      await runStep(index, steps, step);
      if (interrupted) { result({ subtype: "error_during_execution", is_error: true, result: "interrupted" }); return; }
    }
    result({ subtype: "success", is_error: false, result: "", stop_reason: "end_turn" });
  };

  let queue = Promise.resolve();
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    append("inputs.jsonl", message);
    if (message.type === "user") {
      queue = queue.then(runTurn);
    } else if (message.type === "control_response") {
      const resolve = waiting.get(message.response.request_id);
      waiting.delete(message.response.request_id);
      if (resolve) resolve(message.response.response);
    } else if (message.type === "control_request" && message.request.subtype === "interrupt" && !config.ignoreInterrupt) {
      interrupted = true;
      out({ type: "control_response", response: { subtype: "success", request_id: message.request_id } });
      if (wake) wake({});
    }
  });
  lines.on("close", () => process.exit(0));
}
runClaude();
`;

const CODEX_SOURCE = String.raw`
async function runCodex() {
  if (argv[0] === "login") {
    process.stderr.write(config.signedIn ? "Logged in using ChatGPT\n" : "Not logged in\n");
    process.exit(config.signedIn ? 0 : 1);
  }
  const threadId = argv[1] === "resume" ? argv[argv.length - 2] : config.sessionId;
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  append("inputs.jsonl", { prompt });
  const { steps } = nextTurn();
  out({ type: "thread.started", thread_id: threadId });
  out({ type: "turn.started" });
  let counter = 0;
  for (const step of steps) {
    if (commonStep(step)) continue;
    const id = "item_" + counter;
    counter += 1;
    if (step.hang) {
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    } else if (step.fail !== undefined) {
      out({ type: "error", message: step.fail });
      out({ type: "turn.failed", error: { message: step.fail } });
      process.exit(1);
    } else if (step.notice !== undefined) {
      out({ type: "item.completed", item: { id, type: "error", message: step.notice, severity: "warning" } });
    } else if (step.text !== undefined) {
      out({ type: "item.completed", item: { id, type: "agent_message", text: step.text, phase: isFinal(steps, step) ? "final_answer" : "commentary" } });
    } else if (step.tool) {
      const command = String((step.tool.input || {}).command || step.tool.name);
      const failed = step.tool.isError === true;
      out({ type: "item.started", item: { id, type: "command_execution", command, aggregated_output: "", exit_code: null, status: "in_progress" } });
      out({ type: "item.completed", item: { id, type: "command_execution", command, aggregated_output: step.tool.result === undefined ? "done" : step.tool.result, exit_code: failed ? 1 : 0, status: failed ? "failed" : "completed" } });
    }
  }
  out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 5 } });
}
runCodex();
`;

/** The fictional CLI of the example adapter: one process per session, one JSON object per line in both directions. */
const LINE_AGENT_SOURCE = String.raw`
function runLineAgent() {
  if (argv[0] === "whoami") {
    out(config.signedIn ? { signedIn: true, account: config.account } : { signedIn: false });
    process.exit(config.signedIn ? 0 : 1);
  }
  const session = flag("--resume") || config.sessionId;
  const waiting = new Map();
  let stopped = false;
  let wake = null;
  let counter = 0;
  const untilStopped = () => new Promise((resolve) => { wake = resolve; });
  out({ type: "ready", session, model: flag("--model") || "fake-model" });

  const runStep = async (turn, steps, step) => {
    if (commonStep(step)) return;
    if (step.hang) { await untilStopped(); return; }
    counter += 1;
    const id = "m" + turn + "_" + counter;
    if (step.notice !== undefined) {
      out({ type: "warning", text: step.notice });
    } else if (step.text !== undefined) {
      for (const chunk of step.deltas || [step.text]) out({ type: "text", id, chunk });
      out({ type: "message", id, text: step.text, final: isFinal(steps, step) });
    } else if (step.tool) {
      const input = step.tool.input || {};
      out({ type: "tool", id, name: step.tool.name, input });
      let outcome = { ok: step.tool.isError !== true, output: step.tool.result === undefined ? "done" : step.tool.result };
      if (step.tool.approval) {
        out({ type: "ask", id: "ask_" + id, call: id, tool: step.tool.name, input });
        const allowed = await Promise.race([new Promise((resolve) => { waiting.set("ask_" + id, resolve); }), untilStopped()]);
        if (stopped) return;
        if (allowed !== true) outcome = { ok: false, output: "denied" };
      }
      out({ type: "tool_done", id, ok: outcome.ok, output: outcome.output });
    }
  };

  const runTurn = async () => {
    const { index, steps } = nextTurn();
    stopped = false;
    for (const step of steps) {
      if (step.fail !== undefined) { out({ type: "done", status: "failed", error: step.fail }); return; }
      await runStep(index, steps, step);
      if (stopped) { out({ type: "done", status: "stopped" }); return; }
    }
    out({ type: "done", status: "ok", usage: { input: 10, output: 5, context: 1200, window: 200000 } });
  };

  let queue = Promise.resolve();
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    append("inputs.jsonl", message);
    if (message.type === "prompt") {
      queue = queue.then(runTurn);
    } else if (message.type === "approve") {
      const resolve = waiting.get(message.id);
      waiting.delete(message.id);
      if (resolve) resolve(message.allow === true);
    } else if (message.type === "stop" && !config.ignoreInterrupt) {
      stopped = true;
      if (wake) wake();
    }
  });
  lines.on("close", () => process.exit(0));
}
runLineAgent();
`;

const PROTOCOLS: Readonly<Record<string, FakeAgentProtocol>> = {
  "claude-code": { executable: "claude", version: "2.1.355 (Claude Code)", source: CLAUDE_SOURCE },
  codex: { executable: "codex", version: "codex-cli 0.180.0", source: CODEX_SOURCE },
  "line-agent": { executable: "lineagent", version: "lineagent 1.4.0", source: LINE_AGENT_SOURCE },
};

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function readJsonLines(file: string): unknown[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch { return []; }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

/**
 * Writes a stand-in for an agent CLI to a temporary directory: an executable that speaks the CLI's
 * line protocol and plays the scripted turns. It needs no network, no sign-in and no model. `kind` is `claude-code`,
 * `codex` or `line-agent` (the example adapter's CLI); for any other CLI give its `protocol`.
 */
export function createFakeAgentCli(options: { readonly kind: AgentKind; readonly script?: FakeAgentScript; readonly protocol?: FakeAgentProtocol }): FakeAgentCli {
  const protocol = options.protocol ?? (Object.hasOwn(PROTOCOLS, options.kind) ? PROTOCOLS[options.kind] : undefined);
  if (!protocol) throw new Error(`There is no stand-in for the ${options.kind} CLI: pass its protocol.`);
  if (path.basename(protocol.executable) !== protocol.executable) throw new Error("protocol.executable must be a file name.");
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "harnessfn-fake-agent-"));
  const script = options.script ?? {};
  writeFileSync(path.join(directory, "script.json"), JSON.stringify({
    kind: options.kind,
    turns: script.turns ?? [],
    version: script.version ?? protocol.version,
    signedIn: script.signedIn ?? true,
    account: script.account ?? "person@example.com",
    sessionId: script.sessionId ?? "fake-session-1",
    ignoreInterrupt: script.ignoreInterrupt ?? false,
    ignoreSigterm: script.ignoreSigterm ?? false,
  }));
  writeFileSync(path.join(directory, "fake-agent.cjs"), `${FAKE_PRELUDE}\n${protocol.source}\n`);
  const executable = path.join(directory, protocol.executable);
  // A shell wrapper rather than a "#!" line for Node: it works with any install path and passes the directory along.
  writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(directory, "fake-agent.cjs"))} ${quote(directory)} "$@"\n`);
  chmodSync(executable, 0o755);
  return {
    executable,
    directory,
    invocations: () => readJsonLines(path.join(directory, "invocations.jsonl")) as FakeAgentInvocation[],
    inputs: () => readJsonLines(path.join(directory, "inputs.jsonl")),
    children: () => readJsonLines(path.join(directory, "children.jsonl")) as number[],
    cleanup: () => { rmSync(directory, { recursive: true, force: true }); },
  };
}

type EventOf<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;

/** Reads a session's events one at a time and keeps everything it has seen. */
export class AgentEventReader {
  readonly seen: AgentEvent[] = [];
  readonly #iterator: AsyncIterator<AgentEvent>;
  readonly #timeoutMs: number | null;

  /** With `timeoutMs`, waiting longer than that for one event is an error instead of a wait without end. */
  constructor(session: AgentSession, timeoutMs: number | null = null) {
    this.#iterator = session.events[Symbol.asyncIterator]();
    this.#timeoutMs = timeoutMs;
  }

  async #next(waitingFor: string): Promise<IteratorResult<AgentEvent>> {
    if (this.#timeoutMs === null) return this.#iterator.next();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(`No event for ${this.#timeoutMs} ms while waiting for ${waitingFor}; seen: ${this.types().join(", ") || "nothing"}`)); }, this.#timeoutMs ?? 0);
    });
    try { return await Promise.race([this.#iterator.next(), late]); }
    finally { clearTimeout(timer); }
  }

  async until<T extends AgentEvent["type"]>(type: T): Promise<EventOf<T>> {
    for (;;) {
      const next = await this.#next(type);
      if (next.done) throw new Error(`Events ended before ${type}: ${this.types().join(", ")}`);
      this.seen.push(next.value);
      if (next.value.type === type) return next.value as EventOf<T>;
    }
  }

  /** Reads until the stream ends. */
  async rest(): Promise<AgentEvent[]> {
    for (;;) {
      const next = await this.#next("the end of the stream");
      if (next.done) return this.seen;
      this.seen.push(next.value);
    }
  }

  of<T extends AgentEvent["type"]>(type: T): EventOf<T>[] {
    return this.seen.filter((event): event is EventOf<T> => event.type === type);
  }

  /** Event types in order, without text deltas: how many of those arrive depends on timing. */
  types(): string[] {
    return this.seen.map((event) => event.type).filter((type) => type !== "message.delta");
  }
}

export interface AdapterConformanceOptions {
  /** Makes a stand-in for the adapter's CLI that plays `script`. For the CLIs of this package: `(script) => createFakeAgentCli({ kind, script })`. */
  readonly createCli: (script: FakeAgentScript) => FakeAgentCli;
  /** A `--version` line older than the adapter's floor, to check that the probe says so. Left out, that check is skipped. */
  readonly oldVersion?: string;
  /** Longest wait for one event. Defaults to ten seconds. */
  readonly eventTimeoutMs?: number;
}

export interface AdapterConformanceCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Why it failed, or why it was skipped. */
  readonly detail: string | null;
  readonly skipped: boolean;
}

export interface AdapterConformanceReport {
  readonly passed: boolean;
  readonly checks: readonly AdapterConformanceCheck[];
}

function expectThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

class Skip extends Error {}

/**
 * Runs an adapter against a scripted stand-in of its CLI and reports whether it keeps the event contract: a
 * session start with a resume token, text (in deltas where the adapter streams), tool calls, an approval round trip,
 * cancelling a turn, resuming, failures, and closing. It starts no real CLI. Every check gets a CLI of its own from
 * `createCli`, which is cleaned up afterwards.
 */
export async function runAdapterConformance(adapter: AgentAdapter, options: AdapterConformanceOptions): Promise<AdapterConformanceReport> {
  const timeoutMs = options.eventTimeoutMs ?? 10_000;
  const checks: AdapterConformanceCheck[] = [];

  /** One session on a CLI that plays `turns`, closed and cleaned up when `run` returns or throws. */
  async function withSession<T>(script: FakeAgentScript, run: (context: { session: AgentSession; reader: AgentEventReader; cli: FakeAgentCli }) => Promise<T>, extra: { resumeToken?: string; ownHome?: boolean } = {}): Promise<T> {
    const cli = options.createCli(script);
    let session: AgentSession | null = null;
    try {
      session = adapter.start({
        cwd: cli.directory, permission: "edit", executable: cli.executable,
        ...(extra.resumeToken ? { resumeToken: extra.resumeToken } : {}),
        ...(extra.ownHome ? { home: path.join(cli.directory, "agent-home") } : {}),
      });
      return await run({ session, reader: new AgentEventReader(session, timeoutMs), cli });
    } finally {
      await session?.close().catch(() => { /* the check has its result already */ });
      cli.cleanup();
    }
  }

  async function check(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
      checks.push({ name, ok: true, detail: null, skipped: false });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      checks.push(error instanceof Skip ? { name, ok: true, detail, skipped: true } : { name, ok: false, detail, skipped: false });
    }
  }

  await check("describes itself", async () => {
    const problems = agentAdapterProblems(adapter);
    expectThat(problems.length === 0, problems.join("; "));
    expectThat(adapter.description !== undefined, "the adapter has no description");
    expectThat(adapter.versionFloor === adapter.description.versionFloor, "versionFloor and description.versionFloor differ");
  });

  await check("probes without starting a session", async () => {
    const cli = options.createCli({ signedIn: true });
    try {
      const probe = await adapter.probe({ executable: cli.executable });
      expectThat(probe.installed && probe.version !== null, `an installed CLI was reported as ${JSON.stringify(probe)}`);
      expectThat(probe.meetsVersionFloor, `version ${probe.version} was reported as older than the floor ${adapter.versionFloor}`);
      expectThat(probe.signedIn !== false, "a signed-in CLI was reported as signed out");
      const missing = await adapter.probe({ executable: path.join(cli.directory, "no-such-executable") });
      expectThat(!missing.installed && missing.error !== null, "a missing executable must be reported as not installed, with an error");
    } finally {
      cli.cleanup();
    }
    if (options.oldVersion === undefined) return;
    const old = options.createCli({ version: options.oldVersion });
    try {
      const probe = await adapter.probe({ executable: old.executable });
      expectThat(probe.installed && !probe.meetsVersionFloor, `version ${options.oldVersion} must be reported as below the floor`);
    } finally {
      old.cleanup();
    }
  });

  await check("starts a session and answers with text", () => withSession({ turns: [[{ text: "Hello there.", deltas: ["Hello ", "there."] }]], sessionId: "conformance-session" }, async ({ session, reader }) => {
    const turnId = await session.send({ text: "hello" });
    const done = await reader.until("turn.completed");
    expectThat(done.turnId === turnId && done.status === "completed" && done.error === null, `the turn ended as ${JSON.stringify(done)}`);
    const started = reader.of("session.started")[0];
    expectThat(started && started.resumeToken !== "", "no session.started with a resume token arrived before the turn ended");
    expectThat(reader.of("turn.started")[0]?.turnId === turnId, "turn.started must carry the id send() resolved with");
    const answer = reader.of("message.completed").at(-1);
    expectThat(answer?.text === "Hello there." && answer.final, `the final message was ${JSON.stringify(answer)}`);
    const deltas = reader.of("message.delta").filter((delta) => delta.messageId === answer.messageId).map((delta) => delta.text).join("");
    if (adapter.capabilities.streamingText) expectThat(deltas === "Hello there.", `the deltas of the final message join to ${JSON.stringify(deltas)}`);
    expectThat(reader.seen.every((event) => !("turnId" in event) || event.turnId === null || event.turnId === turnId), "an event carried another turn id");
  }));

  await check("reports tool calls", () => withSession({ turns: [[{ tool: { name: "shell", input: { command: "ls" }, result: "notes.txt" } }, { tool: { name: "shell", input: { command: "false" }, result: "failed", isError: true } }, { text: "Done." }]] }, async ({ session, reader }) => {
    await session.send({ text: "list" });
    await reader.until("turn.completed");
    const started = reader.of("tool.started");
    const completed = reader.of("tool.completed");
    expectThat(started.length === 2 && completed.length === 2, `expected two tool calls, saw ${started.length} started and ${completed.length} completed`);
    expectThat(started.every((tool, index) => tool.toolCallId === completed[index]?.toolCallId), "tool.completed must carry the id of its tool.started");
    expectThat(completed[0]?.ok === true && completed[1]?.ok === false, "the first tool succeeded and the second failed");
    expectThat(reader.types().indexOf("tool.started") < reader.types().indexOf("tool.completed"), "tool.started must come before tool.completed");
  }));

  await check("asks the host before a tool and takes the answer", async () => {
    if (!adapter.capabilities.approvals) {
      await withSession({ turns: [[{ hang: {} }]] }, async ({ session }) => {
        const refused = await session.respond("none", { behavior: "allow" }).then(() => null, (error: unknown) => error);
        expectThat(refused !== null, "respond() must reject for an adapter without approvals");
      });
      throw new Skip("the adapter has no host approvals");
    }
    const tool = { name: "shell", input: { command: "rm notes.txt" }, approval: true };
    await withSession({ turns: [[{ tool }, { text: "Removed." }], [{ tool }, { text: "Left alone." }]] }, async ({ session, reader }) => {
      await session.send({ text: "remove it" });
      const asked = await reader.until("approval.requested");
      expectThat(asked.toolName === "shell" && asked.approvalId !== "", `the request was ${JSON.stringify(asked)}`);
      await session.respond(asked.approvalId, { behavior: "allow" });
      await reader.until("turn.completed");
      expectThat(reader.of("approval.resolved")[0]?.behavior === "allow", "approval.resolved must follow an answer");
      expectThat(reader.of("tool.completed")[0]?.ok === true, "an allowed tool must run");
      const again = await session.respond(asked.approvalId, { behavior: "allow" }).then(() => null, (error: unknown) => error);
      expectThat(again !== null, "an approval can be answered once");

      await session.send({ text: "remove it again" });
      const second = await reader.until("approval.requested");
      await session.respond(second.approvalId, { behavior: "deny", message: "No." });
      const done = await reader.until("turn.completed");
      expectThat(done.status === "completed", "a denied tool does not fail the turn");
      expectThat(reader.of("approval.resolved")[1]?.behavior === "deny" && reader.of("tool.completed")[1]?.ok === false, "a denied tool must be reported as not run");
    });
  });

  await check("cancels a turn and keeps the session", () => withSession({ turns: [[{ tool: { name: "shell", input: { command: "ls" } } }, { hang: {} }], [{ text: "Back." }]] }, async ({ session, reader }) => {
    const first = await session.send({ text: "start" });
    // The tool's result shows that the CLI is inside the turn, so the request to stop cannot arrive before it.
    await reader.until("tool.completed");
    const busy = await session.send({ text: "too soon" }).then(() => null, (error: unknown) => error as { code?: string });
    expectThat(busy?.code === "HARNESSFN_TURN_RUNNING", "send() must reject with HARNESSFN_TURN_RUNNING while a turn runs");
    await session.cancelTurn();
    const cancelled = await reader.until("turn.completed");
    expectThat(cancelled.turnId === first && cancelled.status === "cancelled", `the cancelled turn ended as ${JSON.stringify(cancelled)}`);
    const second = await session.send({ text: "again" });
    const done = await reader.until("turn.completed");
    expectThat(done.turnId === second && done.status === "completed", "the session must take another message after a cancelled turn");
  }));

  await check("resumes a conversation by its token", async () => {
    const token = await withSession({ turns: [[{ text: "One." }]], sessionId: "conformance-resume" }, async ({ session, reader }) => {
      await session.send({ text: "first" });
      await reader.until("turn.completed");
      return reader.of("session.started")[0]?.resumeToken ?? "";
    });
    expectThat(token !== "", "the first session reported no resume token");
    await withSession({ turns: [[{ text: "Two." }]], sessionId: "another-session" }, async ({ session, reader, cli }) => {
      await session.send({ text: "second" });
      await reader.until("turn.completed");
      expectThat(cli.invocations().some((started) => started.argv.includes(token)), "the resume token must reach the CLI's arguments");
      expectThat(reader.of("session.started")[0]?.resumeToken === token, "a resumed session reports the token it was resumed with");
    }, { resumeToken: token });
  });

  await check("reports a failed turn and a crash", async () => {
    await withSession({ turns: [[{ fail: "The model is overloaded." }], [{ text: "Fine now." }]] }, async ({ session, reader }) => {
      await session.send({ text: "try" });
      const failed = await reader.until("turn.completed");
      expectThat(failed.status === "failed" && typeof failed.error === "string" && failed.error.includes("overloaded"), `the failed turn ended as ${JSON.stringify(failed)}`);
    });
    await withSession({ turns: [[{ crash: { code: 3, stderr: "out of luck" } }]] }, async ({ session, reader }) => {
      await session.send({ text: "try" });
      const events = await reader.rest();
      const turn = reader.of("turn.completed")[0];
      const ended = events.at(-1);
      expectThat(turn?.status === "failed", "a turn the CLI died in must end as failed");
      expectThat(ended?.type === "session.ended" && ended.reason === "crashed", `the stream must end with session.ended crashed, not ${JSON.stringify(ended)}`);
      await session.closed;
    });
  });

  await check("gives the CLI the chosen home and closes cleanly", async () => {
    const variable = adapter.description?.home.variable;
    await withSession({ turns: [[{ text: "Hi." }]] }, async ({ session, reader, cli }) => {
      await session.send({ text: "hello" });
      await reader.until("turn.completed");
      if (variable) expectThat(cli.invocations().some((started) => started.env[variable] === path.join(cli.directory, "agent-home")), `${variable} must name the chosen home`);
      await session.close();
      await session.close();
      const events = await reader.rest();
      const ended = events.at(-1);
      expectThat(ended?.type === "session.ended" && ended.reason === "closed", "close() must end the stream with session.ended closed");
      await session.closed;
      const after = await session.send({ text: "late" }).then(() => null, (error: unknown) => error as { code?: string });
      expectThat(after?.code === "HARNESSFN_SESSION_CLOSED", "send() must reject with HARNESSFN_SESSION_CLOSED after close()");
    }, { ownHome: true });
  });

  return { passed: checks.every((entry) => entry.ok), checks };
}

/** `runAdapterConformance`, throwing with every failed check named when the adapter does not conform. */
export async function assertAdapterConformance(adapter: AgentAdapter, options: AdapterConformanceOptions): Promise<AdapterConformanceReport> {
  const report = await runAdapterConformance(adapter, options);
  const failed = report.checks.filter((entry) => !entry.ok);
  if (failed.length > 0) throw new Error(`The ${adapter.kind} adapter does not conform:\n${failed.map((entry) => `- ${entry.name}: ${entry.detail}`).join("\n")}`);
  return report;
}
