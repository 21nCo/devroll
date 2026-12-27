import { realpath } from "node:fs/promises";
import { createToolHost } from "@devroll/tools";
import type { CommandContext } from "./contracts.js";
import { catalogTools } from "./tools/catalog.js";

export async function serveMcp(context: CommandContext, version: string): Promise<number> {
  const cwd = await realpath(context.cwd);
  const host = createToolHost({
    info: { name: "devroll", version, instructions: "Use devroll_list to discover Devroll products." },
    toolSets: [catalogTools],
    context: () => ({ cwd }),
    onError: (error) => {
      context.stderr.write(`devroll mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    },
  });
  const connection = await host.serveStdio();
  const abort = () => { void connection.close().catch(() => {}); };
  if (context.signal?.aborted) abort();
  else context.signal?.addEventListener("abort", abort, { once: true });
  try {
    await connection.closed;
    return 0;
  } finally {
    context.signal?.removeEventListener("abort", abort);
  }
}
