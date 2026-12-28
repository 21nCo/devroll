import { describe, expect, it } from "vitest";

import { createCliParser, type CliEvent, type Limits } from "../src/protocol.js";
import type { ProcessExit } from "../src/process.js";

const clean: ProcessExit = { code: 0, signal: null, error: null };
const success = '{"type":"turn.completed"}';
const failure = '{"type":"turn.failed"}';
const bytes = (text: string) => Buffer.from(text, "utf8");
function collect(limits?: Partial<Limits>, kind: "codex" | "claude-code" = "codex") {
  const events: CliEvent[] = [];
  const parser = createCliParser({ kind, limits, emit: (event) => { events.push(event); return true; } });
  return { events, parser };
}

describe("CLI framing", () => {
  it("accepts split UTF-8, split CRLF and a final line without a newline", () => {
    const { parser, events } = collect(undefined, "claude-code");
    const delta = JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "日🌲" } } });
    const final = JSON.stringify({ type: "result", result: "answer", is_error: false });
    for (const byte of bytes(delta + "\r\n" + final)) parser.push(Uint8Array.of(byte));
    expect(events).toEqual([{ type: "assistant.delta", payload: { text: "日🌲" } }]);
    const result = parser.finish(clean);
    expect(result).toEqual({ status: "completed", reason: "ok", exit: clean });
    expect(parser.finish({ ...clean, code: 1 }, true)).toBe(result);
    expect(events.map((event) => event.type)).toEqual(["assistant.delta", "assistant.message", "usage"]);
    expect(() => parser.push(bytes(success))).toThrow(/closed/);
  });

  it.each(["bad", "[]", '{"type":null}', '{"type":"thread.started"}', '{"type":"item.completed","item":1}'])(
    "stops permanently at malformed input %s", (line) => {
      const { parser, events } = collect();
      parser.push(bytes(line + "\n" + success + "\n"));
      parser.push(bytes(success));
      expect(parser.failure).toBe("protocol");
      expect(parser.finish(clean)).toMatchObject({ status: "failed", reason: "protocol" });
      expect(events).toEqual([]);
    },
  );

  it("rejects truncated JSON and invalid UTF-8, including a split, truncated code point", () => {
    for (const suffix of [bytes('{"type":'), Uint8Array.of(0xf0, 0x9f), Uint8Array.of(0xff, 10)]) {
      const { parser } = collect();
      parser.push(bytes(success + "\n"));
      parser.push(suffix);
      expect(parser.finish(clean).reason).toBe("protocol");
    }
    const { parser } = collect();
    parser.push(Buffer.concat([bytes('{"type":"'), Uint8Array.of(0xff), bytes('"}\n')]));
    expect(parser.failure).toBe("protocol");
  });

  it("bounds a partial line before decoding, excludes CRLF and never parses the oversized suffix", () => {
    const lineBytes = bytes(success).length;
    const exact = collect({ lineBytes });
    exact.parser.push(bytes(success + "\r"));
    exact.parser.push(bytes("\n"));
    expect(exact.parser.finish(clean).status).toBe("completed");
    const { parser, events } = collect({ lineBytes });
    parser.push(bytes(success));
    parser.push(bytes("x"));
    expect(parser.failure).toBe("overflow");
    parser.push(bytes("\n" + success + "\n"));
    expect(parser.finish(clean, true).reason).toBe("overflow");
    expect(events).toHaveLength(0);
  });

  it("counts compact UTF-8 bytes including the event envelope", () => {
    const raw = { type: "future", text: "🦉" };
    const size = bytes(JSON.stringify({ type: "provider.event", payload: raw })).length;
    for (const eventBytes of [size, size - 1]) {
      const { parser, events } = collect({ eventBytes });
      parser.push(bytes(JSON.stringify(raw) + "\n"));
      expect(parser.failure).toBe(eventBytes < size ? "overflow" : null);
      expect(events.length).toBe(eventBytes < size ? 0 : 1);
    }
  });

  it("bounds expansion of one record into many events", () => {
    const { parser, events } = collect({ stateBytes: 256, lineBytes: 256, eventBytes: 128 }, "claude-code");
    const content = Array.from({ length: 6 }, () => ({ type: "tool_use" }));
    const raw = bytes(JSON.stringify({ type: "assistant", message: { content } }) + "\n");
    expect(raw.length).toBeLessThan(256);
    parser.push(raw);
    expect(parser.failure).toBe("overflow");
    expect(events).toEqual([]);
  });

  it.each(["refuse", "throw"])("latches overflow if the sink chooses to %s", (behavior) => {
    const offered: string[] = [];
    const parser = createCliParser({
      kind: "codex",
      emit(event) {
        offered.push(event.type);
        if (offered.length === 1) return true;
        if (behavior === "throw") throw new Error("test sink unavailable");
        return false;
      },
    });
    parser.push(bytes('{"type":"future"}\n{"type":"error"}\n' + success + "\n"));
    expect(offered).toEqual(["provider.event", "provider.failure"]);
    expect(parser.finish(clean)).toMatchObject({ status: "failed", reason: "overflow" });
  });

  it.each([
    { lineBytes: 0 }, { queueEvents: 513 }, { eventBytes: 1.5 }, { stateBytes: NaN },
    { lineBytes: 1024 * 1024 + 1 }, { eventBytes: 64, queueBytes: 63 }, { lineBytes: 64, eventBytes: 32, stateBytes: 63 },
  ])("rejects invalid or inconsistent limits %j", (limits) => {
    expect(() => collect(limits)).toThrowError(expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" }));
  });
});

describe("one-shot completion", () => {
  it.each([
    ["", "missing-result"], ['{"type":"error"}', "missing-result"], [failure, "reported-failure"],
    [failure + "\n" + success, "protocol"], [success + "\n" + failure, "protocol"],
  ])("fails closed for %s", (lines, reason) => {
    const { parser } = collect();
    parser.push(bytes(lines));
    expect(parser.finish(clean)).toEqual({ status: "failed", reason, exit: clean });
  });

  it("accepts retry notices before completion but keeps Claude terminal failure on zero exit", () => {
    const { parser } = collect();
    parser.push(bytes('{"type":"error"}\n' + success));
    expect(parser.finish(clean).status).toBe("completed");
    const claude = collect(undefined, "claude-code");
    claude.parser.push(bytes('{"type":"result","is_error":true}'));
    expect(claude.parser.finish(clean).reason).toBe("reported-failure");
  });

  it.each([
    { ...clean, code: 1 }, { ...clean, code: null, signal: "SIGTERM" }, { ...clean, code: null, error: new Error("test spawn error") },
  ] as const)("rejects a bad process exit despite success", (exit) => {
    const { parser } = collect();
    parser.push(bytes(success + "\n"));
    expect(parser.finish(exit)).toEqual({ status: "failed", reason: "exit", exit });
  });

  it("keeps explicit cancellation separate from parser failure", () => {
    const { parser } = collect();
    parser.push(bytes(success));
    expect(parser.finish(clean, true)).toEqual({ status: "cancelled", reason: "aborted", exit: clean });
    for (const fragment of [bytes('{"type":"item.'), Uint8Array.of(0xf0, 0x9f)]) {
      const partial = collect();
      partial.parser.push(fragment);
      expect(partial.parser.finish(clean, true).status).toBe("cancelled");
    }
    const broken = collect();
    broken.parser.push(bytes("bad\n"));
    expect(broken.parser.finish(clean, true).reason).toBe("protocol");
  });
});
