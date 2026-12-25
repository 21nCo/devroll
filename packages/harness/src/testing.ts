import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentKind } from "./types.js";

/** One thing the fake CLI does during a turn. */
export type FakeAgentStep =
  /** An assistant message. Claude Code streams `deltas` (default: the whole text at once). The last message of a turn is the final answer unless `final` says otherwise. */
  | { readonly text: string; readonly deltas?: readonly string[]; readonly final?: boolean }
  /** A tool call and its result. With `approval`, Claude Code first asks the host and reports a denial as a failed result. */
  | { readonly tool: { readonly name: string; readonly input?: Readonly<Record<string, unknown>>; readonly description?: string; readonly result?: string; readonly isError?: boolean; readonly approval?: boolean } }
  /** A warning from the CLI (Codex only). */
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

const DEFAULT_VERSION: Readonly<Record<AgentKind, string>> = { "claude-code": "2.1.355 (Claude Code)", codex: "codex-cli 0.180.0" };

const FAKE_SOURCE = String.raw`"use strict";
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
  const assistant = (id, block) => out({ type: "assistant", message: { id, model, role: "assistant", content: [block] }, session_id: sessionId, parent_tool_use_id: null });
  const result = (fields) => out({ type: "result", session_id: sessionId, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 }, ...fields });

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

if (config.kind === "codex") runCodex();
else runClaude();
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function readJsonLines(file: string): unknown[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch { return []; }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

/**
 * Writes a stand-in for an agent CLI to a temporary directory: an executable that speaks the CLI's
 * line protocol and plays the scripted turns. It needs no network, no sign-in and no model.
 */
export function createFakeAgentCli(options: { readonly kind: AgentKind; readonly script?: FakeAgentScript }): FakeAgentCli {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "harnessfn-fake-agent-"));
  const script = options.script ?? {};
  writeFileSync(path.join(directory, "script.json"), JSON.stringify({
    kind: options.kind,
    turns: script.turns ?? [],
    version: script.version ?? DEFAULT_VERSION[options.kind],
    signedIn: script.signedIn ?? true,
    account: script.account ?? "person@example.com",
    sessionId: script.sessionId ?? "fake-session-1",
    ignoreInterrupt: script.ignoreInterrupt ?? false,
    ignoreSigterm: script.ignoreSigterm ?? false,
  }));
  writeFileSync(path.join(directory, "fake-agent.cjs"), FAKE_SOURCE);
  const executable = path.join(directory, options.kind === "codex" ? "codex" : "claude");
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
