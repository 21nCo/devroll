import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { validateReviewRequest, type ReviewDecisions } from "diffpanel";
import { z } from "zod";
import { apiReviewId, type DaemonClient } from "./daemon-client.js";
import { DiffpanelToolError } from "./errors.js";
import { registerBackupTool, type ReviewBackupStatus, type ReviewLastExport } from "./backup.js";
import { registerWaitTool } from "./wait.js";

interface StoredReview {
  request: { items: { id: string }[] };
  decisions: ReviewDecisions;
  progress: unknown[];
  replies: unknown[];
  backup?: ReviewBackupStatus | null;
  lastExport?: ReviewLastExport | null;
  cursor: number;
}

export interface ToolContext {
  readonly server: McpServer;
  readonly client: DaemonClient;
  /** Receives unexpected errors, which agents only see as `internal`. */
  readonly onError: (error: unknown) => void;
}

function success(structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

function failure(error: DiffpanelToolError): CallToolResult {
  const body = { error: { code: error.code, message: error.message, ...error.details } };
  return { isError: true, content: [{ type: "text", text: `${error.code}: ${error.message}` }], structuredContent: body };
}

async function run(context: ToolContext, body: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    return success(await body());
  } catch (error) {
    if (error instanceof DiffpanelToolError) return failure(error);
    context.onError(error);
    return failure(new DiffpanelToolError("internal", `Unexpected error: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** Maps a daemon error code to another one for one call. */
async function recode<T>(codes: Readonly<Record<string, [string, string]>>, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const mapped = error instanceof DiffpanelToolError ? codes[error.code] : undefined;
    if (mapped) throw new DiffpanelToolError(mapped[0], mapped[1], {}, { cause: error });
    throw error;
  }
}

const reviewId = z.string().min(1).describe("The review's reviewId.");
const itemId = z.string().min(1).describe("The item's id in the review request.");
const note = z.string().optional().describe("A short note the owner sees next to the item's status.");

// `$.items[0].title: Required` is path `$.items[0].title`, rule `Required`. A key with unusual characters is quoted.
const ISSUE = /^(\$(?:\.[A-Za-z_$][\w$]*|\[\d+\]|\["(?:[^"\\]|\\.)*"\])*): ([\s\S]*)$/;

function issue(line: string): { path: string; rule: string } {
  const match = ISSUE.exec(line);
  return match ? { path: match[1]!, rule: match[2]! } : { path: "$", rule: line };
}

export function registerTools(context: ToolContext): void {
  const { server, client } = context;
  // What this session last read for each decided item: the action chosen and the event cursor of that read.
  const reads = new Map<string, Map<string, { actionId: string | null; cursor: number }>>();
  const path = (id: string) => `/api/reviews/${apiReviewId(id)}`;
  const find = async (id: string): Promise<StoredReview | null> => {
    try {
      return await client.request("GET", path(id)) as StoredReview;
    } catch (error) {
      if (error instanceof DiffpanelToolError && error.code === "not_found") return null;
      throw error;
    }
  };
  const read = async (id: string): Promise<StoredReview> => {
    const stored = await find(id);
    if (!stored) throw new DiffpanelToolError("review_not_found", `There is no review ${JSON.stringify(id)}.`);
    return stored;
  };
  const requireItem = (stored: StoredReview, id: string) => {
    if (!stored.request.items.some((item) => item.id === id)) {
      throw new DiffpanelToolError("unknown_item", `The review has no item ${JSON.stringify(id)}.`);
    }
  };

  server.registerTool("publish_review", {
    title: "Publish a review",
    description: "Validates a diffpanel.review/1 request, stores it as the review's next revision and returns its local URL. " +
      "Decisions the owner already made on items that did not change carry over; clearedItemIds lists decided items the new revision reset. " +
      "Post the URL where the ask lives. A validation failure lists each JSON path and rule; a revision that is not higher than the stored one fails with revision_not_newer.",
    inputSchema: { request: z.unknown().meta({ type: "object", description: "The diffpanel.review/1 request." }) },
  }, ({ request }) => run(context, async () => {
    const validation = validateReviewRequest(request);
    if (!validation.valid) {
      const issues = validation.errors.map(issue);
      throw new DiffpanelToolError("invalid_request", `The request is not a valid diffpanel.review/1: ${validation.errors.join("; ")}`, { issues });
    }
    const { reviewId: id, revision } = validation.request;
    apiReviewId(id);
    const prior = await find(id);
    if (prior && revision <= prior.decisions.revision) {
      throw new DiffpanelToolError("revision_not_newer", `Revision ${revision} is not higher than the stored revision ${prior.decisions.revision}.`);
    }
    const published = await recode({
      invalid_revision: ["revision_not_newer", "The revision is not higher than the stored revision."],
      revision_conflict: ["revision_not_newer", "The revision is not higher than the stored revision."],
    }, () => client.request("POST", "/api/reviews", request)) as { snapshot: string; url: string; apiUrl: string };
    const decided = (stored: StoredReview | null) => stored?.decisions.decisions.map((decision) => decision.itemId) ?? [];
    const result = { reviewId: id, revision, snapshot: published.snapshot, url: published.url };
    try {
      const carriedOver = decided(await find(id));
      return { ...result, carriedOverItemIds: carriedOver, clearedItemIds: decided(prior).filter((itemId) => !carriedOver.includes(itemId)) };
    } catch (error) {
      // The revision is stored; do not hide its URL because the follow-up read failed.
      context.onError(error);
      return { ...result, carriedOverItemIds: null, clearedItemIds: null };
    }
  }));

  // Reads a review and remembers what this session saw of each decided item. Replaces this review's reads, so an
  // item a new revision removed is no longer remembered.
  const readAndRemember = async (id: string, cancelled?: AbortSignal) => {
    const { decisions, progress, replies, backup = null, lastExport = null, cursor } = await read(id);
    // A cancelled call's answer is discarded, so what it read must not count as seen.
    if (cancelled?.aborted) throw new DiffpanelToolError("cancelled", "The call was cancelled.");
    reads.set(id, new Map([...decisions.open, ...decisions.decisions.map((decision) => decision.itemId)].map((itemId) => [
      itemId, { actionId: decisions.decisions.find((decision) => decision.itemId === itemId)?.actionId ?? null, cursor },
    ])));
    return { decisions, reports: decisions.reports ?? [], progress, replies, backup, lastExport, cursor };
  };

  /** Reads review decisions and reports without updating this session's remembered reads. */
  const peekReview = async (id: string, cancelled?: AbortSignal) => {
    const { decisions } = await read(id);
    if (cancelled?.aborted) throw new DiffpanelToolError("cancelled", "The call was cancelled.");
    return { decisions, reports: decisions.reports ?? [] };
  };

  server.registerTool("get_decisions", {
    title: "Get decisions",
    description: "Reads a review's current decisions (diffpanel.decisions/1), report receipts, progress, replies, latest backup status and latest export without waiting. " +
      "mark_working and mark_applied compare against what you read here.",
    inputSchema: { reviewId },
  }, ({ reviewId: id }) => run(context, () => readAndRemember(id)));

  registerWaitTool(context, { read: readAndRemember, peek: peekReview, run: (body) => run(context, body) });
  registerBackupTool(context, { run: (body) => run(context, body) });

  server.registerTool("list_reviews", {
    title: "List reviews",
    description: "Lists the reviews in the local library, newest first, with their local URLs. " +
      "Archived reviews are left out unless includeArchived is true; get_decisions still reads an archived review.",
    inputSchema: {
      state: z.enum(["open", "submitted"]).optional().describe("Only reviews in this state."),
      includeArchived: z.boolean().optional().describe("Also list archived reviews. Default false."),
    },
  }, ({ state, includeArchived }) => run(context, async () => {
    const query = new URLSearchParams();
    if (state) query.set("state", state);
    if (includeArchived) query.set("includeArchived", "true");
    return { reviews: await client.request("GET", `/api/reviews${query.size ? `?${query}` : ""}`) };
  }));

  for (const [name, status, verb] of [["mark_working", "working", "is working on"], ["mark_applied", "applied", "has applied"]] as const) {
    server.registerTool(name, {
      title: status === "working" ? "Mark an item as being worked on" : "Mark an item as applied",
      description: `Tells the owner the agent ${verb} the decision on an item. Read the review with get_decisions first. ` +
        "Fails with decision_changed when the item's current action differs from the one you last read for it; read the review again and act on the new decision.",
      inputSchema: { reviewId, itemId, note },
    }, ({ reviewId: id, itemId: item, note: text }) => run(context, async () => {
      // Take the session's read before any await: a concurrent get_decisions must not change what this call compares.
      const seen = reads.get(id)?.get(item);
      const stored = await read(id);
      const changed = new DiffpanelToolError("decision_changed",
        "The owner changed this item's decision since you read it. Read the review with get_decisions and act on the new decision.");
      // An item that a new revision removed is a decision that changed, if this session had read it.
      if (!seen) requireItem(stored, item);
      else if (!stored.request.items.some((entry) => entry.id === item)) throw changed;
      if (!seen) throw new DiffpanelToolError("decision_not_read", "Read the review with get_decisions before reporting progress on an item.");
      const current = stored.decisions.decisions.find((decision) => decision.itemId === item)?.actionId ?? null;
      if (current === null && seen.actionId === null) throw new DiffpanelToolError("not_decided", "The owner has not decided this item yet.");
      if (current !== seen.actionId) throw changed;
      // The cursor of the read refuses a change made and undone since then.
      const send = (revision: number) => recode({ stale_decision: ["decision_changed", changed.message] },
        () => client.request("POST", `${path(id)}/progress`, { revision, itemId: item, decisionCursor: seen.cursor, status, note: text ?? null }));
      try {
        await send(stored.decisions.revision);
      } catch (error) {
        if (!(error instanceof DiffpanelToolError) || error.code !== "invalid_revision") throw error;
        // A revision was published meanwhile: go on only if the decision is still the one that was read.
        const latest = await find(id);
        if (latest?.decisions.decisions.find((decision) => decision.itemId === item)?.actionId !== seen.actionId) throw changed;
        await send(latest.decisions.revision);
      }
      return { reviewId: id, itemId: item, status };
    }));
  }

  server.registerTool("reply", {
    title: "Reply in an item's thread",
    description: "Posts a reply in an item's thread, for the owner to read next to the item.",
    inputSchema: { reviewId, itemId, text: z.string().min(1).describe("The reply.") },
  }, ({ reviewId: id, itemId: item, text }) => run(context, async () => {
    const stored = await read(id);
    requireItem(stored, item);
    return { reply: await client.request("POST", `${path(id)}/replies`, { revision: stored.decisions.revision, itemId: item, text }) };
  }));
}
