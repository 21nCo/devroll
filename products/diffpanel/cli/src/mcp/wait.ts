import type { ReportReceipt, ReviewDecisions } from "diffpanel";
import { z } from "zod";
import type { ReviewBackupStatus } from "./backup.js";
import { apiReviewId, type DaemonEvent } from "./daemon-client.js";
import { DiffpanelToolError } from "./errors.js";
import type { ToolContext } from "./tools.js";

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 1800;
// After the first event that wakes the agent, events that follow at once go into the same return.
const BATCH_IDLE_MS = 150;
const HEARTBEAT_MS = 20_000;
const WAKING = new Set([
  "decided", "changed", "cleared", "refresh_requested", "submitted", "reopened",
  "decision_asked", "decision_ask_withdrawn", "export_ready",
]);

export interface WaitDeps {
  /** Reads the stored review and remembers what this session saw, as get_decisions does. */
  readonly read: (reviewId: string, cancelled?: AbortSignal) => Promise<{
    decisions: ReviewDecisions; reports: ReportReceipt[]; progress: unknown[]; replies: unknown[]; backup: ReviewBackupStatus | null; cursor: number;
  }>;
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
    description: "Waits until the owner decides, changes or clears an item, asks for a refresh, submits or reopens the review, " +
      "asks for or withdraws a decision on a report line, or an export is ready (`export_ready`). " +
      "Returns {outcome: \"events\", events, decisions, reports, progress, replies, backup, cursor}. " +
      "Act on the decisions you get, even when the review is not complete, " +
      "and call again with the returned cursor. Without a cursor it returns at once with the current decisions and a cursor. " +
      "When nothing actionable happens in time it returns outcome \"timeout\" and the same cursor. " +
      "Report reads, acknowledgments, backup status updates, and your own progress and replies never end the wait.",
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
      const { cursor: sequence, ...current } = await deps.read(id, extra.signal);
      return { outcome, events, ...current, cursor: encodeCursor(id, sequence) };
    }
    const path = `/api/reviews/${apiReviewId(id)}`;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), (timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000);
    // A cancelled call, or a closed connection, ends the wait without reading: the caller never sees that answer.
    const signal = AbortSignal.any([abort.signal, extra.signal]);
    // A client that asked for progress resets its own request timeout with each heartbeat.
    const progressToken = extra._meta?.progressToken;
    let beats = 0;
    const heartbeat = progressToken === undefined ? undefined : setInterval(() => {
      beats += 1;
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: beats, message: "Waiting for the owner" } })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    const stream = client.events(path, after, signal);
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
      abort.abort();
      await stream.return(undefined).catch(() => undefined);
    }
    if (extra.signal.aborted) throw new DiffpanelToolError("cancelled", "The wait was cancelled.");
    // A timeout preserves the input cursor, even when the stream delivered events that do not wake the agent.
    if (events.length === 0) outcome = "timeout";
    // Read after the events for current receipts and decisions. Resume from the stream, not the newer snapshot.
    const current = await deps.read(id, extra.signal);
    return { outcome, events, ...current, cursor: outcome === "timeout" ? cursor! : encodeCursor(id, seen) };
  }));
}
