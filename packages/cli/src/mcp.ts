import { realpath } from "node:fs/promises";
import { createToolHost } from "@devroll/tools";
import type { CommandContext, MountedTools } from "./contracts.js";
import { catalogTools } from "./tools/catalog.js";

function errorMessage(error: unknown): string {
  if (error instanceof AggregateError) return `${error.message} ${error.errors.map(errorMessage).join(" ")}`;
  return error instanceof Error ? error.message : String(error);
}

export async function serveMcp(context: CommandContext, version: string): Promise<number> {
  const mounted: MountedTools[] = [];
  let cleanup: Promise<void> | undefined;
  const closeMounted = () => cleanup ??= (async () => {
    const results = await Promise.allSettled(mounted.map(async group => group.close()));
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "MCP group cleanup failed.");
  })();
  const onError = (error: unknown) => { context.stderr.write(`devroll mcp: ${errorMessage(error)}\n`); };

  try {
    if (context.signal?.aborted) return 0;
    const cwd = await realpath(context.cwd);
    const toolContext = { cwd, env: { ...context.env } };
    for (const load of [
      () => import("./groups/dev.js"),
      () => import("./groups/review.js"),
      () => import("./groups/probe.js"),
    ]) {
      const { group } = await load();
      mounted.push(await group.mountTools(toolContext));
    }
    if (context.signal?.aborted) {
      await closeMounted();
      return 0;
    }
    const host = createToolHost({
      info: { name: "devroll", version, instructions: "Use devroll_list to discover Devroll products." },
      toolSets: [catalogTools, ...mounted.map(group => group.set)],
      context: () => toolContext,
      onError,
    });
    const connection = await host.serveStdio(closeMounted);
    const abort = () => { void connection.close().catch(() => {}); };
    context.signal?.addEventListener("abort", abort, { once: true });
    if (context.signal?.aborted) abort();
    try {
      await connection.closed;
      return 0;
    } finally {
      context.signal?.removeEventListener("abort", abort);
    }
  } catch (error) {
    onError(error);
    if (!cleanup) {
      try { await closeMounted(); }
      catch (error) { onError(error); }
    }
    return 1;
  }
}
