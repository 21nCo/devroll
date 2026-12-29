import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { packageVersion } from "../version.js";
import { registerControlTools } from "./controls.js";
import { DaemonClient } from "./daemon-client.js";
import { ANNOUNCE_RULE, HANDLED_EVENT_RULE, registerTools, SESSION_RULE } from "./tools.js";

/** The MCP server's name and version (the package's) as it reports them to clients. */
export const ITERBAR_MCP_SERVER_INFO = Object.freeze({ name: "iterbar", version: packageVersion() });

/** How often a waiting `wait_for_feedback` sends a progress notification to a client that asked for progress. */
export const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * What every MCP client receives at initialize, with or without the Iterbar skill. It prescribes the same loop as the
 * skill: the cursor supplies new events, and unacknowledged feedback checks for earlier work. A filtered listing
 * hands the cursor back unchanged and the next wait would return its items again. Delivery is at
 * least once (a cursor compacted after a large burst, or cut short by a wait's timeout, can hand an event over again),
 * so it also gives the rule for recognising an event the agent already handled, and the session rule for what still
 * needs the agent when a session starts or ends. It also says when to announce a preview update instead of replying.
 */
export const ITERBAR_MCP_INSTRUCTIONS = `Iterbar collects UI feedback that users leave on a running dev page (comments on elements and choices between
variants) and shows your replies and statuses in its dev bar. Every tool talks to the project's Iterbar daemon; when it
is not running, tools fail with error code daemon_unavailable and you should ask the user to run \`iterbar dev\`.
Iterbar shows seen and working automatically. Reads such as get_feedback, get_batch, unfiltered list_feedback and
wait_for_feedback record delivery. Filtered list_feedback and list_unacknowledged_feedback leave delivery unchanged.
Set the status to working when work begins. Use replies for substantive updates, such as what changed or a specific
question the user can answer.
Loop: start with list_feedback without filters, keep its cursor, and read list_unacknowledged_feedback for pending work.
After that, for events arriving since your cursor, take new work only from list_feedback without filters and with
your latest cursor or from wait_for_feedback with your latest cursor. Use the pending keys to decide which events
still need handling, including earlier work your cursor already passed. Follow the session rule below for pending
events and interrupted work. Always continue with the newest cursor, including one that a failed wait_for_feedback
returns next to its error. An unfiltered list_feedback or any wait_for_feedback counts pending event keys in unacknowledged. Check
list_unacknowledged_feedback when it is positive or null, including on a timeout. Items the user sent together from the bar's
draft tray share a batchId: when pending original feedback carries one, read the batch with get_batch and work through
its actionable pending comments and interrupted work you are resuming as one change.
A later user reply on one item of a batch concerns that thread only. A filtered list_feedback (status, kind, since or batchId) hands your cursor back unchanged, so use it only to look
things up, never to pick up work.
${ANNOUNCE_RULE}
${SESSION_RULE}
${HANDLED_EVENT_RULE}`;

export interface IterbarMcpServerOptions {
  /** Absolute, real path of the project whose daemon the tools use. */
  readonly projectRoot: string;
  /** Defaults to {@link DEFAULT_HEARTBEAT_MS}. */
  readonly heartbeatMs?: number;
  /** Per daemon request; see {@link DaemonClient}. */
  readonly requestTimeoutMs?: number;
  /** Receives unexpected errors, which agents only see as `internal`. Defaults to writing them to stderr. */
  readonly onError?: (error: unknown) => void;
}

export interface IterbarMcpServer {
  readonly server: McpServer;
  /** Ends every pending wait and closes the transport. Idempotent. */
  close(): Promise<void>;
}

function defaultOnError(error: unknown): void {
  process.stderr.write(`iterbar mcp: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
}

/** An MCP server whose tools are clients of the project's Iterbar daemon; connect it to a transport to serve. */
export function createIterbarMcpServer(options: IterbarMcpServerOptions): IterbarMcpServer {
  const client = new DaemonClient({
    projectRoot: options.projectRoot,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  const server = new McpServer(ITERBAR_MCP_SERVER_INFO, { instructions: ITERBAR_MCP_INSTRUCTIONS });
  const closing = new AbortController();
  server.server.onclose = () => closing.abort(new Error("The MCP server closed"));
  const context = {
    server,
    client,
    closing: closing.signal,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    onError: options.onError ?? defaultOnError,
  };
  registerTools(context);
  registerControlTools(context);
  let closed: Promise<void> | undefined;
  return {
    server,
    close() {
      closing.abort(new Error("The MCP server closed"));
      closed ??= server.close();
      return closed;
    },
  };
}
