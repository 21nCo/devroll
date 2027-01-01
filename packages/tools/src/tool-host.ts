import { randomUUID } from "node:crypto";
import process from "node:process";
import { createMcpFnServer, errorResult, McpFnError, McpFnRegistry, type McpFnRequestExtra, type McpFnToolDefinition } from "@mcpfn/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

type CallToolResult = Awaited<ReturnType<McpFnToolDefinition["handler"]>>;

export interface ToolSet<TContext> {
  readonly name: string;
  readonly tools: readonly McpFnToolDefinition<TContext>[];
}

export interface ToolHostOptions<TContext> {
  readonly info: {
    readonly name: string;
    readonly version: string;
    readonly instructions: string;
  };
  readonly toolSets: readonly ToolSet<TContext>[];
  readonly context: () => TContext | Promise<TContext>;
  readonly onError?: (error: unknown) => void;
}

export interface ToolHost<TContext> {
  readonly registry: McpFnRegistry<TContext>;
  /** Calls a tool in process and returns the same result shape as MCP. */
  call(name: string, args: unknown, signal?: AbortSignal): Promise<CallToolResult>;
  /** Closes owned resources after active calls finish and before the protocol closes. */
  serveStdio(closeResources?: () => Promise<void>): Promise<{
    close(): Promise<void>;
    readonly closed: Promise<void>;
  }>;
  webHandler(): Promise<(request: Request) => Promise<Response>>;
}

class StdioCalls {
  readonly #controller = new AbortController();
  readonly #pending = new Set<Promise<unknown>>();

  run<T>(requestSignal: AbortSignal, execute: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    const signal = AbortSignal.any([requestSignal, this.#controller.signal]);
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return execute(signal);
    });
    this.#pending.add(pending);
    const forget = () => { this.#pending.delete(pending); };
    void pending.then(forget, forget);
    return pending;
  }

  abort(): void {
    this.#controller.abort(new Error("MCP connection is closing."));
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.#pending);
  }
}

class HostRegistry<TContext> extends McpFnRegistry<TContext> {
  readonly stdioRequests = new WeakMap<McpFnRequestExtra, StdioCalls>();

  override callTool(...request: Parameters<McpFnRegistry<TContext>["callTool"]>) {
    const [name, args, context, extra, observer] = request;
    const calls = this.stdioRequests.get(extra);
    if (!calls) return super.callTool(...request);

    // Keep the SDK's request cancellation and extend it to the stdio lifetime.
    return calls.run(extra.signal, (signal) => super.callTool(name, args, context, { ...extra, signal }, observer));
  }
}

export function createToolHost<TContext>(options: ToolHostOptions<TContext>): ToolHost<TContext> {
  const registry = new HostRegistry<TContext>();
  const owners = new Map<string, string>();
  for (const set of options.toolSets) {
    for (const tool of set.tools) {
      const previous = owners.get(tool.name);
      if (previous !== undefined) throw new Error(`Tool ${tool.name} is defined by both ${previous} and ${set.name}.`);
      owners.set(tool.name, set.name);
      registry.register(tool);
    }
  }
  const onError = options.onError ?? ((error: unknown) => {
    process.stderr.write(`${options.info.name}: ${error instanceof Error ? error.message : String(error)}\n`);
  });
  const server = (context: (extra: McpFnRequestExtra) => TContext | Promise<TContext>) => createMcpFnServer({
    info: options.info,
    registry,
    context,
    onError: ({ error }) => onError(error),
  });

  const call: ToolHost<TContext>["call"] = async (name, args, signal) => {
    try {
      const unavailable = (method: string) => new McpFnError(
        "MCPFN_NO_MCP_CONNECTION", `extra.${method} is not available outside an MCP connection`,
      );
      return await registry.callTool(name, args, await options.context(), {
        signal: signal ?? new AbortController().signal,
        requestId: `local-${randomUUID()}`,
        async sendNotification() { throw unavailable("sendNotification"); },
        async sendRequest() { throw unavailable("sendRequest"); },
      });
    } catch (error) {
      return errorResult(error);
    }
  };

  return {
    registry,
    call,
    async serveStdio(closeResources) {
      const input = process.stdin;
      const transport = new StdioServerTransport(input, process.stdout);
      const calls = new StdioCalls();
      let resolveClosed!: () => void;
      let rejectClosed!: (reason: unknown) => void;
      const closed = new Promise<void>((resolve, reject) => {
        resolveClosed = resolve;
        rejectClosed = reject;
      });
      // Startup can fail before a caller receives the promise.
      void closed.catch(() => {});
      let closing = false;
      let closingProtocol = false;
      let transportClosed: Promise<void> | undefined;
      let inputError: Error | undefined;
      let instance: ReturnType<typeof server> | undefined;

      async function finish() {
        const failures: unknown[] = [];
        try {
          await connected;
        } catch (error) {
          failures.push(error);
        }
        await calls.drain();
        try {
          await closeResources?.();
        } catch (error) {
          failures.push(error);
        }
        try {
          closingProtocol = true;
          await instance?.close();
        } catch (error) {
          failures.push(error);
        } finally {
          input.off("end", onDisconnect);
          input.off("close", onDisconnect);
          input.off("error", onInputError);
        }
        if (inputError) failures.unshift(inputError);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, "MCP shutdown failed.");
      }

      function close(): Promise<void> {
        if (!closing) {
          closing = true;
          transport.onmessage = undefined;
          calls.abort();
          void finish().then(resolveClosed, rejectClosed);
        }
        return closed;
      }
      const onDisconnect = () => { void close(); };
      const onInputError = (error: Error) => {
        inputError ??= error;
        onDisconnect();
      };

      // The protocol chains onclose during connect. A transport-initiated close
      // must also drain owned work before removing the protocol's listeners.
      transport.onclose = onDisconnect;
      const closeTransport = transport.close.bind(transport);
      transport.close = () => closingProtocol ? (transportClosed ??= closeTransport()) : close();
      const send = transport.send.bind(transport);
      transport.send = (message) => closing ? Promise.resolve() : send(message);

      const connected = Promise.resolve().then(async () => {
        if (closing) return;
        instance = server((extra) => {
          registry.stdioRequests.set(extra, calls);
          return calls.run(extra.signal, () => options.context());
        });
        await instance.connect(transport);
      });
      input.once("end", onDisconnect);
      input.once("close", onDisconnect);
      input.on("error", onInputError);
      if (input.errored) onInputError(input.errored);
      else if (input.readableEnded || input.destroyed) onDisconnect();

      try {
        await connected;
      } catch {
        await close(); // Reject with the startup error and any cleanup failure.
      }
      return { close, closed };
    },
    async webHandler() {
      const handle = await server(() => options.context()).createWebStandardHandler();
      return (request) => handle(request);
    },
  };
}
