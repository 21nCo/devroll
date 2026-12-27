import { createMcpFnServer, McpFnRegistry, type McpFnToolDefinition } from "@mcpfn/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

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
  serveStdio(): Promise<{
    close(): Promise<void>;
    readonly closed: Promise<void>;
  }>;
  webHandler(): Promise<(request: Request) => Promise<Response>>;
}

export function createToolHost<TContext>(options: ToolHostOptions<TContext>): ToolHost<TContext> {
  const registry = new McpFnRegistry<TContext>();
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
  const server = () => createMcpFnServer({
    info: options.info,
    registry,
    context: () => options.context(),
    onError: ({ error }) => onError(error),
  });

  return {
    registry,
    async serveStdio() {
      const instance = server();
      const input = process.stdin;
      const transport = new StdioServerTransport(input, process.stdout);
      let resolveClosed!: () => void;
      let rejectClosed!: (reason: unknown) => void;
      const closed = new Promise<void>((resolve, reject) => {
        resolveClosed = resolve;
        rejectClosed = reject;
      });
      // Startup can fail before a caller receives the promise.
      void closed.catch(() => {});
      let shutdown: Promise<void> | undefined;
      const close = (cause?: Error): Promise<void> => {
        shutdown ??= Promise.resolve().then(async () => {
          try {
            await connected;
          } catch {
            // Close even if connecting only partially succeeded.
          }
          try {
            await instance.close();
            if (cause) throw cause;
          } finally {
            input.off("end", onEnd);
            input.off("close", onEnd);
            input.off("error", onInputError);
          }
        });
        return shutdown;
      };
      const settle = (cause?: Error) => {
        void close(cause).then(resolveClosed, rejectClosed);
      };
      const onEnd = () => settle();
      const onInputError = (error: Error) => settle(error);

      input.once("end", onEnd);
      input.once("close", onEnd);
      input.once("error", onInputError);
      const connected = instance.connect(transport);
      try {
        await connected;
      } catch (error) {
        await close().catch(onError);
        throw error;
      }
      const protocolClose = transport.onclose;
      transport.onclose = () => {
        try {
          protocolClose?.();
        } finally {
          settle();
        }
      };
      if (input.readableEnded || input.destroyed) settle();

      return {
        async close() {
          settle();
          await closed;
        },
        closed,
      };
    },
    async webHandler() {
      const handle = await server().createWebStandardHandler();
      return (request) => handle(request);
    },
  };
}
