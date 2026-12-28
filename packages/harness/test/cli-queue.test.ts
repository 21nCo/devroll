import { describe, expect, it } from "vitest";

import { createCliQueue } from "../src/owned.js";
import { createCliParser, type CliEvent } from "../src/protocol.js";

const delta = (text: string): CliEvent => ({ type: "assistant.delta", payload: { text } });
const size = (event: CliEvent) => Buffer.byteLength(JSON.stringify(event));
const emoji = delta("🌲");
const eventBytes = size(emoji);
const clean = { code: 0, signal: null, error: null };

describe("createCliQueue", () => {
  it.each([
    { queueBytes: 2 * eventBytes - 1, queueEvents: 2 },
    { queueBytes: 2 * eventBytes, queueEvents: 1 },
  ])("latches overflow at either ceiling %j and keeps the accepted prefix", async (limits) => {
    const queue = createCliQueue({ ...limits, eventBytes });
    expect(queue.offer(emoji)).toBe(true);
    expect(queue.offer(emoji)).toBe(false);
    expect(queue.stats()).toEqual({ bytes: eventBytes, count: 1, overflow: true });
    const reader = queue.events[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({ done: false, value: emoji });
    expect(queue.offer(delta(""))).toBe(false);
    expect((await reader.next()).done).toBe(true);
    expect(queue.stats()).toEqual({ bytes: 0, count: 0, overflow: true });
  });

  it("charges owned UTF-8 envelopes, releases capacity on read and drains FIFO without merging", async () => {
    const queue = createCliQueue({ eventBytes, queueBytes: 2 * eventBytes, queueEvents: 2 });
    const input = { type: "assistant.delta" as const, payload: { text: "🌲" } };
    expect(queue.offer(input)).toBe(true);
    input.payload.text = "changed";
    const second = delta("two");
    expect(queue.offer(second)).toBe(true);
    const reader = queue.events[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual(emoji);
    expect(queue.stats().bytes).toBe(size(second));
    expect(queue.offer(emoji)).toBe(true);
    queue.end();
    queue.end();
    expect(queue.offer(emoji)).toBe(false);
    expect((await reader.next()).value).toEqual(second);
    expect((await reader.next()).value).toEqual(emoji);
    expect((await reader.next()).done).toBe(true);
    expect(queue.stats()).toEqual({ bytes: 0, count: 0, overflow: false });
  });

  it("refuses an oversized event even with a waiting reader", async () => {
    const queue = createCliQueue({ eventBytes: eventBytes - 1 });
    const pending = queue.events[Symbol.asyncIterator]().next();
    expect(queue.offer(emoji)).toBe(false);
    expect((await pending).done).toBe(true);
    expect(queue.stats()).toEqual({ bytes: 0, count: 0, overflow: true });
  });

  it("preserves the first pending next and closes it on return", async () => {
    const queue = createCliQueue();
    const reader = queue.events[Symbol.asyncIterator]();
    expect(() => queue.events[Symbol.asyncIterator]()).toThrow(/one reader/);
    const first = reader.next();
    await expect(reader.next()).rejects.toThrow(/pending/);
    expect(queue.offer(emoji)).toBe(true);
    expect(await first).toEqual({ done: false, value: emoji });
    const pending = reader.next();
    await reader.return!();
    expect((await pending).done).toBe(true);
    expect(queue.offer(emoji)).toBe(false);
    expect((await reader.next()).done).toBe(true);
  });

  it("releases unread items when the consumer leaves", async () => {
    const queue = createCliQueue();
    queue.offer(emoji);
    await queue.events[Symbol.asyncIterator]().return!();
    expect(queue.stats()).toEqual({ bytes: 0, count: 0, overflow: false });
  });

  it("shares limit validation with the parser", () => {
    for (const limits of [{ queueEvents: 0 }, { queueEvents: 513 }, { queueBytes: 1 }, { eventBytes, stateBytes: 1 }]) {
      expect(() => createCliQueue(limits)).toThrowError(expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" }));
    }
  });

  it("reports a refused emit outside the full queue even without a reader", async () => {
    const queue = createCliQueue({ queueEvents: 1 });
    const parser = createCliParser({ kind: "codex", emit: queue.offer });
    parser.push(Buffer.from('{"type":"thread.started","thread_id":"test-session"}\n{"type":"turn.completed"}\n'));
    expect(parser.finish(clean)).toEqual({ status: "failed", reason: "overflow", exit: clean });
    expect(await Array.fromAsync(queue.events)).toEqual([{ type: "session", payload: { sessionId: "test-session" } }]);
  });

  it("bounds parser state even when the queue can accept more", () => {
    const limits = { lineBytes: 128, eventBytes: 128, stateBytes: 128 };
    const queue = createCliQueue(limits);
    const parser = createCliParser({ kind: "codex", emit: queue.offer, limits });
    parser.push(Buffer.alloc(128, 32));
    expect(parser.failure).toBeNull();
    parser.push(Buffer.from(' {"type":"turn.completed"}\n'));
    expect(parser.finish(clean).reason).toBe("overflow");
    expect(queue.stats()).toEqual({ bytes: 0, count: 0, overflow: false });
  });
});
