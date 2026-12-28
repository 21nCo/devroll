import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { McpFnToolDefinition } from "@mcpfn/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createToolHost, defineTool, type ToolHost, type ToolSet } from "../src/index.js";

const stdio = vi.hoisted(() => ({} as { stdin: PassThrough; stdout: PassThrough }));
vi.mock("node:process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:process")>();
  return {
    ...original,
    default: new Proxy(original.default, {
      get(process, key) {
        if (key === "stdin" || key === "stdout") return stdio[key];
        return Reflect.get(process, key);
      },
    }),
  };
});

type Context = { cwd: string };
const info = { name: "test-host", version: "0.1.0", instructions: "Read test records." };
const context = () => ({ cwd: "test-workspace" });
const result = (text: string) => ({ content: [{ type: "text" as const, text }] });
const toolSet = (...tools: McpFnToolDefinition<Context>[]): ToolSet<Context> => ({ name: "test-set", tools });
type Connection = Awaited<ReturnType<ToolHost<Context>["serveStdio"]>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function observeAbort(signal: AbortSignal, aborted: () => void): Promise<void> {
  if (signal.aborted) {
    aborted();
    return Promise.resolve();
  }
  return new Promise((resolve) => signal.addEventListener("abort", () => {
    aborted();
    resolve();
  }, { once: true }));
}

function send(message: object) {
  stdio.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

describe("MCP tool host", () => {
  let connection: Connection | undefined;
  let lines: ReturnType<typeof createInterface>;
  let responses: AsyncIterator<string>;
  let id: number;

  beforeEach(() => {
    stdio.stdin = new PassThrough();
    stdio.stdout = new PassThrough();
    lines = createInterface({ input: stdio.stdout });
    responses = lines[Symbol.asyncIterator]();
    id = 0;
  });

  afterEach(async () => {
    await connection?.close().catch(() => {});
    connection = undefined;
    lines.close();
    stdio.stdin.destroy();
    stdio.stdout.destroy();
  });

  async function request(method: string, params?: object) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    const response = await responses.next();
    expect(response.done).toBe(false);
    const message = JSON.parse(response.value);
    expect(message).toMatchObject({ jsonrpc: "2.0", id: requestId });
    expect(message).not.toHaveProperty("error");
    return message.result;
  }

  async function start(
    set: ToolSet<Context>,
    closeResources?: () => Promise<void>,
    createContext: () => Context | Promise<Context> = context,
  ) {
    connection = await createToolHost({ info, toolSets: [set], context: createContext }).serveStdio(closeResources);
    const initialized = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.1.0" },
    });
    expect(initialized).toMatchObject({ serverInfo: { name: info.name, version: info.version }, instructions: info.instructions });
    send({ method: "notifications/initialized" });
    return connection;
  }

  it("rejects duplicate names and identifies their contributing sets", () => {
    const tool = defineTool({
      name: "test_read",
      description: "Read a test record.",
      input: z.strictObject({}),
      handler: () => result("test-record"),
    });
    expect(() => createToolHost({
      info,
      context,
      toolSets: [{ name: "first", tools: [tool] }, { name: "second", tools: [tool] }],
    })).toThrow("Tool test_read is defined by both first and second.");
    expect(stdio.stdin.listenerCount("data")).toBe(0);
  });

  it("publishes annotations and rejects invalid strict inputs before executing", async () => {
    const read = vi.fn((args: { limit: number }, callContext: Context) => result(`${callContext.cwd}:${args.limit}`));
    const readTool = defineTool({
      name: "test_read",
      description: "Read test records.",
      input: z.strictObject({ limit: z.number().int().min(1).max(10) }),
      annotations: { readOnlyHint: true },
      handler: read,
    });
    const writeTool = defineTool({
      name: "test_write",
      description: "Write a test record.",
      input: z.strictObject({}),
      annotations: { readOnlyHint: false },
      handler: () => result("test-record"),
    });
    await start(toolSet(readTool, writeTool));

    const listed = await request("tools/list");
    expect(listed.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "test_read",
        inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["limit"], additionalProperties: false },
        annotations: { readOnlyHint: true },
      }),
      expect.objectContaining({ name: "test_write", annotations: { readOnlyHint: false } }),
    ]));
    for (const args of [{}, { limit: "1" }, { limit: 1.5 }, { limit: 1, unexpected: true }]) {
      expect(await request("tools/call", { name: "test_read", arguments: args })).toMatchObject({ isError: true });
    }
    expect(read).not.toHaveBeenCalled();
    expect(await request("tools/call", { name: "test_read", arguments: { limit: 2 } })).toMatchObject(result("test-workspace:2"));
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([false, true])("forwards client cancellation to the selected callback (invalid input: %s)", async (invalid) => {
    const started = deferred();
    const cancelled = deferred();
    const call = async (signal: AbortSignal) => {
      const waiting = observeAbort(signal, cancelled.resolve);
      started.resolve();
      await waiting;
      return result("cancelled");
    };
    const handler = vi.fn<McpFnToolDefinition<Context>["handler"]>((_args, _context, extra) => call(extra.signal));
    const handleInvalidArguments = vi.fn<NonNullable<McpFnToolDefinition<Context>["handleInvalidArguments"]>>(
      (_args, _issues, _context, extra) => call(extra.signal),
    );
    await start(toolSet({
      name: "test_wait",
      description: "Wait for cancellation.",
      inputSchema: { type: "object", additionalProperties: false },
      handler,
      handleInvalidArguments,
    }));

    const requestId = ++id;
    send({ id: requestId, method: "tools/call", params: { name: "test_wait", arguments: invalid ? { unexpected: true } : {} } });
    await started.promise;
    send({ method: "notifications/cancelled", params: { requestId, reason: "test cancellation" } });
    await cancelled.promise;
    expect(handler).toHaveBeenCalledTimes(invalid ? 0 : 1);
    expect(handleInvalidArguments).toHaveBeenCalledTimes(invalid ? 1 : 0);
    await request("ping");
  });

  it("closes cleanly at EOF with no sessions", async () => {
    const closeResources = vi.fn(async () => {});
    const serving = await start(toolSet(), closeResources);
    stdio.stdin.end();
    await serving.closed;
    await serving.close();
    expect(closeResources).toHaveBeenCalledOnce();
    expect(stdio.stdin.listenerCount("data")).toBe(0);
  });

  it("drains an active operation and closes the owned session before closing the protocol", async () => {
    const sessions = new Set<string>();
    const started = deferred();
    const cancelled = deferred();
    const finishOperation = deferred();
    const cleaning = deferred();
    const finishCleanup = deferred();
    const events: string[] = [];
    const closeResources = vi.fn(async () => {
      events.push("cleanup started");
      cleaning.resolve();
      await finishCleanup.promise;
      sessions.delete("test-session");
      events.push("session closed");
    });
    const startSession = defineTool({
      name: "test_session_start",
      description: "Start a test session.",
      input: z.strictObject({}),
      handler() {
        sessions.add("test-session");
        return result("test-session");
      },
    });
    const operate = defineTool({
      name: "test_wait",
      description: "Wait for cancellation.",
      input: z.strictObject({}),
      async handler(_args, _context, { signal }) {
        const waiting = observeAbort(signal, cancelled.resolve);
        started.resolve();
        await waiting;
        await finishOperation.promise;
        events.push("operation finished");
        return result("cancelled");
      },
    });
    const serving = await start(toolSet(startSession, operate), closeResources);
    void serving.closed.then(() => { events.push("closed"); }, () => {});
    try {
      await request("tools/call", { name: "test_session_start", arguments: {} });
      send({ id: ++id, method: "tools/call", params: { name: "test_wait", arguments: {} } });
      await started.promise;
      stdio.stdin.end();
      await cancelled.promise;
      expect(closeResources).not.toHaveBeenCalled();
      expect(sessions.has("test-session")).toBe(true);

      finishOperation.resolve();
      await cleaning.promise;
      expect(serving.close()).toBe(serving.closed);
      expect(stdio.stdin.listenerCount("data")).toBe(1);
      expect(events).toEqual(["operation finished", "cleanup started"]);

      finishCleanup.resolve();
      await serving.closed;
      expect(sessions.size).toBe(0);
      expect(stdio.stdin.listenerCount("data")).toBe(0);
      expect(events).toEqual(["operation finished", "cleanup started", "session closed", "closed"]);
      expect(closeResources).toHaveBeenCalledOnce();
    } finally {
      finishOperation.resolve();
      finishCleanup.resolve();
    }
  });

  it("stops admitting calls during explicit shutdown", async () => {
    const cleaning = deferred();
    const finishCleanup = deferred();
    const handler = vi.fn(() => result("test-record"));
    const serving = await start(toolSet(defineTool({
      name: "test_read",
      description: "Read a test record.",
      input: z.strictObject({}),
      handler,
    })), async () => {
      cleaning.resolve();
      await finishCleanup.promise;
    });
    const closed = serving.close();
    try {
      await cleaning.promise;
      send({ id: ++id, method: "tools/call", params: { name: "test_read", arguments: {} } });
    } finally {
      finishCleanup.resolve();
    }
    await closed;
    expect(handler).not.toHaveBeenCalled();
  });

  it("joins pending context creation without admitting its tool after shutdown begins", async () => {
    const contextStarted = deferred();
    const finishContext = deferred();
    const events: string[] = [];
    const handler = vi.fn(() => result("test-record"));
    const serving = await start(toolSet(defineTool({
      name: "test_read",
      description: "Read a test record.",
      input: z.strictObject({}),
      handler,
    })), async () => {
      events.push("resources closed");
    }, async () => {
      contextStarted.resolve();
      await finishContext.promise;
      events.push("context ready");
      return context();
    });
    try {
      send({ id: ++id, method: "tools/call", params: { name: "test_read", arguments: {} } });
      await contextStarted.promise;
      const closed = serving.close();
      finishContext.resolve();
      await closed;
      expect(events).toEqual(["context ready", "resources closed"]);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      finishContext.resolve();
    }
  });

  it("rejects closed after failed EOF cleanup and still releases protocol listeners", async () => {
    const failure = new Error("test cleanup failed");
    const closeResources = vi.fn(async () => { throw failure; });
    const serving = await start(toolSet(), closeResources);
    stdio.stdin.end();
    await expect(serving.closed).rejects.toBe(failure);
    await expect(serving.close()).rejects.toBe(failure);
    expect(stdio.stdin.listenerCount("data")).toBe(0);
    expect(stdio.stdin.listenerCount("error")).toBe(0);
    expect(closeResources).toHaveBeenCalledOnce();
  });

  it("cleans up on stdin close without EOF", async () => {
    const closeResources = vi.fn(async () => {});
    const serving = await start(toolSet(), closeResources);
    stdio.stdin.destroy();
    await serving.closed;
    expect(closeResources).toHaveBeenCalledOnce();
  });

  it("cleans up and rejects closed on stdin error", async () => {
    const error = new Error("test input failed");
    const closeResources = vi.fn(async () => {});
    const serving = await start(toolSet(), closeResources);
    stdio.stdin.destroy(error);
    await expect(serving.closed).rejects.toBe(error);
    expect(closeResources).toHaveBeenCalledOnce();
    expect(stdio.stdin.listenerCount("error")).toBe(0);
  });
});
