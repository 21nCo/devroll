import { describe, expect, it } from "vitest";

import { normalizeRecord, type Native } from "../src/protocol.js";

const codex = (record: unknown) => normalizeRecord("codex", record);
const claude = (record: unknown) => normalizeRecord("claude-code", record);
const assistant = (model: string, content: Native[] = [], parent: string | null = null) => ({
  type: "assistant", message: { model, content }, parent_tool_use_id: parent,
});

describe("Codex CLI records", () => {
  it("keeps session, answer, conversation totals and cache data in order", () => {
    const usage = { input_tokens: 20, cached_input_tokens: 12, output_tokens: 4 };
    const records = [
      { type: "thread.started", thread_id: "test-thread" },
      { type: "item.completed", item: { type: "agent_message", text: "finished" } },
      { type: "turn.completed", usage },
    ].map(codex);
    expect(records.map((record) => record.terminal)).toEqual([null, null, "success"]);
    expect(records.flatMap((record) => record.events)).toEqual([
      { type: "session", payload: { sessionId: "test-thread" } },
      { type: "assistant.message", payload: { text: "finished" } },
      { type: "usage", payload: { native: usage, inputTokens: 20, outputTokens: 4 } },
    ]);
    const completed = { type: "turn.completed" };
    expect(codex(completed)).toEqual({ terminal: "success", events: [{ type: "provider.event", payload: completed }] });
  });

  it.each(["command_execution", "file_change", "mcp_tool_call", "web_search"])("preserves both phases of %s", (type) => {
    const item = { type, id: "test-item", details: { nested: true } };
    for (const phase of ["started", "completed"]) {
      const { events } = codex({ type: "item." + phase, item });
      expect(events).toEqual([{ type: "tool." + phase, payload: { item } }]);
      const [event] = events;
      if (event.type !== "tool.started" && event.type !== "tool.completed") throw new Error("Expected tool item");
      expect(event.payload.item).not.toBe(item);
    }
  });

  it("keeps other items as diagnostics and distinguishes retries from failure", () => {
    const item = { type: "item.completed", item: { type: "error", message: "retrying" } };
    const retry = { type: "error", message: "reconnecting" };
    const failure = { type: "turn.failed", error: { message: "stopped" } };
    expect(codex(item).events).toEqual([{ type: "provider.event", payload: item }]);
    expect(codex(retry)).toEqual({
      terminal: null, events: [{ type: "provider.failure", payload: { terminal: false, message: retry.message, native: retry } }],
    });
    expect(codex(failure)).toEqual({
      terminal: "failure", events: [{ type: "provider.failure", payload: { terminal: true, message: "stopped", native: failure } }],
    });
  });
});

describe("Claude Code CLI records", () => {
  it("distinguishes partial text, tool blocks, model evidence, final text and per-turn usage", () => {
    const tool = { type: "tool_use", id: "test-call", name: "Read", input: { path: "README.md" } };
    const response = { type: "tool_result", tool_use_id: tool.id, content: "done" };
    const usage = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 };
    const modelUsage = { sonnet: { inputTokens: 2 }, other: { outputTokens: 1 } };
    const records = [
      { type: "system", subtype: "init", session_id: "test-session", model: "ignore" },
      { type: "stream_event", event: { delta: { type: "thinking_delta", text: "ignore" } } },
      { type: "stream_event", event: { delta: { type: "text_delta", text: "part" } } },
      assistant("sonnet", [{ type: "text", text: "part" }, tool]),
      { type: "user", message: { content: [response] } },
      { type: "result", result: "final", is_error: false, usage, modelUsage, total_cost_usd: 0.01 },
    ].map(claude);
    expect(records.map((record) => record.terminal)).toEqual([null, null, null, null, null, "success"]);
    expect(records.flatMap((record) => record.events)).toEqual([
      { type: "session", payload: { sessionId: "test-session" } },
      { type: "assistant.delta", payload: { text: "part" } },
      { type: "tool.started", payload: { item: tool } },
      { type: "model", payload: { model: "sonnet" } },
      { type: "tool.completed", payload: { item: response } },
      { type: "assistant.message", payload: { text: "final" } },
      { type: "usage", payload: { inputTokens: 2, outputTokens: 3, costUsd: 0.01, native: usage, modelUsage } },
    ]);
  });

  it("emits fallback before the top-level model and excludes synthetic or nested model evidence", () => {
    const main = assistant("opus");
    expect(claude(main).events).toEqual([
      { type: "provider.event", payload: main }, { type: "model", payload: { model: "opus" } },
    ]);
    for (const record of [assistant("other", [], "test-parent"), assistant("<synthetic>"), assistant(" ")]) {
      expect(claude(record).events).toEqual([{ type: "provider.event", payload: record }]);
    }
  });

  it("reports an error even with a success subtype and limits native fields before usage", () => {
    const native = { subtype: "success", terminal_reason: "api_error", api_error_status: 404, is_error: true };
    const raw = { type: "result", ...native, result: "failed", detail: "unused" };
    expect(claude(raw)).toEqual({
      terminal: "failure",
      events: [
        { type: "provider.failure", payload: { message: "failed", terminal: true, native } },
        { type: "usage", payload: { native: null, modelUsage: null } },
      ],
    });
    const [event] = claude({ ...raw, subtype: "x".repeat(500) }).events;
    if (event.type !== "provider.failure") throw new Error("Expected provider failure");
    expect(event.payload.native.subtype).toHaveLength(200);
  });
});

describe("CLI record validation", () => {
  it.each([
    null, [], new Date(0), { type: 1 }, { type: "result", is_error: "false" }, { type: "result", is_error: false, usage: [] },
    { type: "assistant", message: { content: "not blocks" } }, { type: "user", message: { content: [null] } },
    { type: "system", subtype: "init", session_id: "--bad" },
  ])("rejects invalid structure %j", (raw) => {
    expect(() => claude(raw)).toThrowError(expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" }));
  });

  it("bounds unknown records and snapshots their native fields", () => {
    const raw = { type: "future", nested: { count: 1 } };
    const mapped = codex(raw);
    raw.nested.count = 2;
    expect(mapped.events[0].payload).toEqual({ type: "future", nested: { count: 1 } });
    expect(() => codex({ type: "future", body: "x".repeat(1024 * 1024) })).toThrow(/byte limit/);
    expect(() => codex({ type: "item.completed", item: [] })).toThrow(/Malformed/);
  });
});
