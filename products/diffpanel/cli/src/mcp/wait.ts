import { z } from "zod";
import { apiReviewId, type DaemonEvent } from "./daemon-client.js";
import { DiffpanelToolError } from "./errors.js";
import type { ToolContext } from "./tools.js";

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 1800;
// After the first event that wakes the agent, events that follow at once go into the same return.
const BATCH_IDLE_MS = 150;
const HEARTBEAT_MS = 20_000;
// The owner's changes. The agent's own progress and replies never wake it.
const WAKING = new Set(["decided", "changed", "cleared", "refresh_requested", "submitted", "reopened"]);

export interface WaitDeps {
  /** Reads the stored review and remembers what this session saw, as get_decisions does. */
  readonly read: (reviewId: string) => Promise<{ decisions: unknown; progress: unknown[]; replies: unknown[]; cursor: number }>;
  readonly run: (body: () => Promise<Record<string, unknown>>) => Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult>;
}

export function encodeCursor(reviewId: string, sequence: number): string {
  return Buffer.from(JSON.stringify({ r: reviewId, s: sequence }), "utf8").toString("base64url");
}

export function decodeCursor(reviewId: string, cursor: string): number {
  const invalid = () => new DiffpanelToolError("invalid_cursor", "The cursor is not one this review returned. Call wait_for_decisions without a cursor to start again.");
  let value: unknown;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw invalid();
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  const { r, s } = (value ?? {}) as { r?: unknown; s?: unknown };
  if (r !== reviewId || typeof s !== "number" || !Number.isSafeInteger(s) || s < 0) throw invalid();
  return s;
}

export function registerWaitTool(context: ToolContext, deps: WaitDeps): void {
  const { server, client } = context;
  server.registerTool("wait_for_decisions", {
    title: "Wait for decisions",
    description: "Waits until the owner decides, changes or clears an item, asks for a refresh, submits or reopens the review, then returns " +
      "{outcome: \"events\", events, decisions, progress, replies, cursor}. Act on the decisions you get, even when the review is not complete, " +
      "and call again with the returned cursor. Without a cursor it returns at once with the current decisions and a cursor. " +
      "When nothing happens in time it returns outcome \"timeout\" and the same cursor. Your own progress and replies never end the wait.",
    inputSchema: {
      reviewId: z.string().min(1).describe("The review's reviewId."),
      cursor: z.string().optional().describe("The cursor of the last return; omit it for the first call."),
      timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).optional()
        .describe(`How long to wait; default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}.`),
    },
  }, ({ reviewId: id, cursor, timeoutSeconds }, extra) => deps.run(async () => {
    const after = cursor === undefined ? null : decodeCursor(id, cursor);
    const events: DaemonEvent[] = [];
    let seen = after ?? 0;
    let outcome: "events" | "timeout" = "events";
    if (after === null) {
      const first = await deps.read(id);
      return { outcome, events, decisions: first.decisions, progress: first.progress, replies: first.replies, cursor: encodeCursor(id, first.cursor) };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), (timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000);
    // A cancelled call, or a closed connection, ends the wait without reading: the caller never sees that answer.
    const stop = () => abort.abort();
    extra.signal.addEventListener("abort", stop, { once: true });
    // A client that asked for progress resets its own request timeout with each heartbeat.
    const progressToken = extra._meta?.progressToken;
    let beats = 0;
    const heartbeat = progressToken === undefined ? undefined : setInterval(() => {
      beats += 1;
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: beats, message: "Waiting for the owner" } })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    const stream = client.events(`/api/reviews/${apiReviewId(id)}`, after, abort.signal);
    try {
      for (;;) {
        const pending = stream.next();
        let result: IteratorResult<DaemonEvent> | undefined;
        if (events.length === 0) {
          result = await pending;
        } else {
          // Events that follow the first one at once join the same return; a later one stays for the next call.
          let idle: NodeJS.Timeout | undefined;
          result = await Promise.race([pending, new Promise<undefined>((resolve) => { idle = setTimeout(resolve, BATCH_IDLE_MS, undefined); })]);
          clearTimeout(idle);
          if (!result) {
            pending.catch(() => undefined);
            break;
          }
        }
        if (result.done) break;
        seen = result.value.sequence;
        if (WAKING.has(result.value.kind)) events.push(result.value);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      extra.signal.removeEventListener("abort", stop);
      abort.abort();
      await stream.return(undefined).catch(() => undefined);
    }
    if (extra.signal.aborted) throw new DiffpanelToolError("cancelled", "The wait was cancelled.");
    // The agent's own events it skipped stay behind the cursor, so a timeout returns the cursor it was given.
    if (events.length === 0) outcome = "timeout";
    // Read after the events: the decisions are current, and the cursor names the last event returned.
    const current = await deps.read(id);
    return { outcome, events, decisions: current.decisions, progress: current.progress, replies: current.replies, cursor: outcome === "timeout" ? cursor! : encodeCursor(id, seen) };
  }));
}
