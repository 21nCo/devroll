# @devroll/tools

Compose named sets of MCP tools on one registry. The Devroll CLI uses this package to serve commands formerly provided by DevFn, ProbeFn and ReviewFn.

## Compose a host

The package requires Node.js 22.13 or later. Install `@devroll/tools` and `zod` to use the example. Use a strict Zod object to reject unexpected fields. Set `readOnlyHint` to describe the operation for clients. Enforce permissions inside the handler.

```ts
import { createToolHost, defineTool } from "@devroll/tools";
import { z } from "zod";

const list = defineTool({
  name: "workspace_list",
  description: "List entries in the current workspace.",
  input: z.strictObject({}),
  annotations: { readOnlyHint: true },
  handler(_args, context: { entries: string[] }, { signal }) {
    signal.throwIfAborted();
    return {
      content: [{ type: "text", text: JSON.stringify(context.entries) }],
      structuredContent: { entries: context.entries },
    };
  },
});

const host = createToolHost({
  info: { name: "workspace", version: "0.1.0", instructions: "Use workspace_list to list entries." },
  toolSets: [{ name: "workspace", tools: [list] }],
  context: () => ({ entries: ["README.md"] }),
});

const connection = await host.serveStdio();
await connection.closed;
```

`createToolHost` rejects duplicate names and identifies both sets. `toolError(code, message, details?)` creates a client-visible error. Use `onError` for unexpected errors whose details are withheld from clients.

`serveStdio(closeResources?)` accepts an optional async callback for resources owned by the connection. On stdin EOF, close, error or an explicit `connection.close()`, the host stops accepting calls, aborts and drains active work, awaits the callback, and closes the protocol. Both `connection.close()` and `connection.closed` report shutdown failures. Send diagnostics to stderr and reserve stdout for MCP messages.

`webHandler()` returns a Web Standard request handler for Streamable HTTP.

## First-time Devroll setup

1. Preview the manifest with `devroll dev init`, write it with `devroll dev init --yes`, then review the file and run `devroll up --trust`.
2. Run `devroll dev setup` for local HTTPS names. A worktree's default address contains a hash. Use `devroll up --name shop` to serve `https://shop.localhost`.
3. Install Probe browsers with `devroll probe browsers install`.
4. Run `devroll review init` and set up Docker with the pinned test image specified by the review policy.

Run `devroll mcp` from a trusted workspace to serve its tools over stdio.
