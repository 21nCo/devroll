import { assertSessionId } from "./cli-resume.js";
import { assertKind } from "./cli-version.js";
import { HarnessError } from "./errors.js";
import type { KnownAgentKind as Kind } from "./types.js";
import { usageWindows } from "./usage-windows.js";
import { asNumber, asRecord, asString, clip, type JsonRecord } from "./values.js";

export type Native = JsonRecord;
export type LimitWindow = { window: string; utilization: number | null; resetsAt: string | null; status: string | null };
export type Payloads = {
  session: { sessionId: string };
  "assistant.delta": { text: string };
  "assistant.message": { text: string };
  "tool.started": { item: Native };
  "tool.completed": { item: Native };
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number; native: Native | null; modelUsage?: Native | null };
  model: { model: string };
  rate_limit: { windows: readonly LimitWindow[] };
  "provider.failure": { message: string; terminal: boolean; native: Native };
  "provider.event": Native;
};
export type CliEvent = { [K in keyof Payloads]: { type: K; payload: Payloads[K] } }[keyof Payloads];
export type RecordResult = { events: readonly CliEvent[]; terminal: "success" | "failure" | null };

const CODEX_TOOLS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);
export const MAX_RECORD_BYTES = 1024 * 1024;

export class RecordOverflow extends HarnessError {
  constructor() {
    super("HARNESSFN_INVALID_OPTION", "CLI record exceeds the byte limit.");
  }
}

function malformed(): never {
  throw new HarnessError("HARNESSFN_INVALID_OPTION", "Malformed CLI record.");
}

function object(value: unknown): Native {
  const result = asRecord(value);
  if (!result || (Object.getPrototypeOf(result) !== Object.prototype && Object.getPrototypeOf(result) !== null)) malformed();
  return result;
}

function optionalText(value: unknown): string | null {
  if (value == null) return null;
  return asString(value) ?? malformed();
}

function session(value: unknown): CliEvent {
  const sessionId = asString(value) ?? malformed();
  assertSessionId(sessionId);
  return { type: "session", payload: { sessionId } };
}

function usage(record: Native, claude: boolean): CliEvent {
  const native = record.usage == null ? null : object(record.usage);
  const payload: Payloads["usage"] = { native };
  const input = asNumber(native?.input_tokens);
  const output = asNumber(native?.output_tokens);
  if (input !== null) payload.inputTokens = input;
  if (output !== null) payload.outputTokens = output;
  if (claude) {
    const cost = asNumber(record.total_cost_usd);
    if (cost !== null) payload.costUsd = cost;
    payload.modelUsage = record.modelUsage == null ? null : object(record.modelUsage);
  }
  return { type: "usage", payload };
}

type Add = (event: CliEvent) => void;

function codexRecord(record: Native, add: Add): RecordResult["terminal"] {
  switch (record.type) {
    case "thread.started":
      add(session(record.thread_id));
      break;
    case "item.started":
    case "item.completed": {
      const item = object(record.item);
      const completed = record.type === "item.completed";
      if (typeof item.type !== "string") malformed();
      if (CODEX_TOOLS.has(item.type)) {
        add({ type: completed ? "tool.completed" : "tool.started", payload: { item } });
      } else if (completed && item.type === "agent_message") {
        const text = optionalText(item.text);
        if (text) add({ type: "assistant.message", payload: { text } });
      }
      break;
    }
    case "turn.completed":
      if (record.usage != null) add(usage(record, false));
      return "success";
    case "turn.failed":
    case "error": {
      const terminal = record.type === "turn.failed";
      const message = asString(asRecord(record.error)?.message) ?? asString(record.message) ?? "Codex reported a failure";
      add({ type: "provider.failure", payload: { terminal, message, native: record } });
      return terminal ? "failure" : null;
    }
  }
  return null;
}

function claudeMessage(record: Native, add: Add): void {
  const assistant = record.type === "assistant";
  const message = object(record.message);
  const blocks = message.content ?? [];
  if (!Array.isArray(blocks)) malformed();
  let tools = false;
  for (const block of blocks) {
    const item = object(block);
    if (typeof item.type !== "string") malformed();
    if (item.type !== (assistant ? "tool_use" : "tool_result")) continue;
    add({ type: assistant ? "tool.started" : "tool.completed", payload: { item } });
    tools = true;
  }
  if (!tools) add({ type: "provider.event", payload: record });
  const model = asString(message.model);
  if (assistant && record.parent_tool_use_id === null && model?.trim() && model !== "<synthetic>") {
    add({ type: "model", payload: { model } });
  }
}

function claudeResult(record: Native, add: Add): "success" | "failure" {
  if (typeof record.is_error !== "boolean") malformed();
  const text = optionalText(record.result);
  if (record.is_error) {
    const native: Native = { is_error: true };
    for (const field of ["subtype", "terminal_reason", "api_error_status"]) {
      const value = record[field];
      if (typeof value === "string") native[field] = clip(value, 200);
      else if (value === null || (field === "api_error_status" && asNumber(value) !== null)) native[field] = value;
    }
    const message = text || asString(native.subtype) || "Claude Code reported a failure";
    add({ type: "provider.failure", payload: { terminal: true, message, native } });
  } else if (text) {
    add({ type: "assistant.message", payload: { text } });
  }
  add(usage(record, true));
  return record.is_error ? "failure" : "success";
}

function claudeRecord(record: Native, add: Add): RecordResult["terminal"] {
  switch (record.type) {
    case "system":
      if (record.subtype === "init") add(session(record.session_id));
      break;
    case "stream_event": {
      const event = object(record.event);
      const delta = event.delta == null ? null : object(event.delta);
      const text = delta?.type === "text_delta" ? optionalText(delta.text) : null;
      if (text) add({ type: "assistant.delta", payload: { text } });
      break;
    }
    case "assistant":
    case "user":
      claudeMessage(record, add);
      break;
    case "result":
      return claudeResult(record, add);
    case "rate_limit_event": {
      const windows = usageWindows("claude-code", record);
      if (windows.length) add({ type: "rate_limit", payload: { windows } });
      break;
    }
  }
  return null;
}

function compact(value: Native | CliEvent): string {
  try { return JSON.stringify(value); }
  catch { return malformed(); }
}

/** Keep one record's expansion bounded, including the envelopes of many small tool calls. */
export function boundedRecord(kind: Kind, value: unknown, eventBytes: number, stateBytes: number): RecordResult {
  assertKind(kind);
  const record = object(value);
  if (typeof record.type !== "string" || !record.type.trim()) malformed();
  const events: CliEvent[] = [];
  let bytes = 0;
  const add = (event: CliEvent) => {
    const json = compact(event);
    const size = Buffer.byteLength(json);
    bytes += size;
    if (size > eventBytes || bytes > stateBytes) throw new RecordOverflow();
    events.push(JSON.parse(json));
  };
  const terminal = kind === "codex" ? codexRecord(record, add) : claudeRecord(record, add);
  if (!events.length && !(kind === "claude-code" && record.type === "stream_event")) {
    add({ type: "provider.event", payload: record });
  }
  return { events, terminal };
}

/** The host frames and bounds the original line before parsing it. */
export function normalizeRecord(kind: Kind, record: unknown): RecordResult {
  return boundedRecord(kind, record, MAX_RECORD_BYTES, 2 * MAX_RECORD_BYTES);
}
