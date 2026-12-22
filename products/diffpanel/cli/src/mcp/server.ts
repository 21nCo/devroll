import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DaemonClient, type DaemonClientOptions } from "./daemon-client.js";
import { registerTools } from "./tools.js";

const { version } = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("@diffpanel/cli/package.json"), "utf8")) as { version: string };

export const DIFFPANEL_MCP_SERVER_INFO = Object.freeze({ name: "diffpanel", version });

export const DIFFPANEL_MCP_INSTRUCTIONS = `Diffpanel shows the owner a review of decisions on their machine and returns each decision to you.
Loop: store any screenshots with add_assets, publish_review with a diffpanel.review/1 request, post the returned URL where the ask lives, then read the owner's
decisions with get_decisions, or wait for them with wait_for_decisions, which returns as soon as the owner acts and
whose returned cursor goes into the next call. Before acting on a decided item, read it with get_decisions; report mark_working while you
apply it and mark_applied when done. When either fails with decision_changed, the owner changed that decision: read it
again. Answer an item's questions with reply. Publish a changed request as a higher revision of the same reviewId. When
no Diffpanel daemon runs, the tools start \`diffpanel serve\` themselves.`;

export interface DiffpanelMcpServerOptions extends DaemonClientOptions {
  /** Receives unexpected errors, which agents only see as `internal`. Defaults to writing them to stderr. */
  readonly onError?: (error: unknown) => void;
}

export interface DiffpanelMcpServer {
  readonly server: McpServer;
  close(): Promise<void>;
}

/** An MCP server whose tools are clients of the Diffpanel review daemon; connect it to a transport to serve. */
export function createDiffpanelMcpServer(options: DiffpanelMcpServerOptions): DiffpanelMcpServer {
  const server = new McpServer(DIFFPANEL_MCP_SERVER_INFO, { instructions: DIFFPANEL_MCP_INSTRUCTIONS });
  registerTools({
    server,
    client: new DaemonClient(options),
    home: options.home,
    onError: options.onError ?? ((error) => {
      process.stderr.write(`diffpanel mcp: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    }),
  });
  return { server, close: () => server.close() };
}
