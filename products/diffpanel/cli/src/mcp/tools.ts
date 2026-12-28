/// <reference lib="es2024.string" />
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { AssetStore, defaultDiffpanelHome, MAX_ASSET_BYTES, type AssetRecord } from "@diffpanel/storage";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { validateReviewRequest, type ReviewDecisions, type ReviewRequest } from "diffpanel";
import { z } from "zod";
import { describeFailure, type AddedFile, type FailedFile } from "../assets/assets-command.js";
import { apiReviewId, type DaemonClient } from "./daemon-client.js";
import { isGeneratedDevrollReport, verdictItem } from "./devroll-verdict.js";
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
  /** The Diffpanel home whose local library stores images and reviews. Defaults to `defaultDiffpanelHome()`. */
  readonly home?: string;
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

const assetFileInput = z.union([
  z.strictObject({ path: z.string().min(1).describe("Absolute path to a local PNG, JPEG or WebP file.") }),
  z.strictObject({
    name: z.string().min(1).describe("Filename or label for this image."),
    base64: z.string().min(1).describe("Base64-encoded PNG, JPEG or WebP image bytes."),
  }),
]);
type AssetFileInput = z.infer<typeof assetFileInput>;
type AssetFailure = FailedFile["error"];

const MAX_BASE64_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
// Allow CRLF line wrapping every 64 chars at most; reject larger raw strings before copying.
const MAX_BASE64_RAW_CHARS = MAX_BASE64_CHARS + Math.ceil(MAX_BASE64_CHARS / 64) * 2;
const MAX_CALL_BASE64_CHARS = MAX_BASE64_RAW_CHARS + 1024 * 1024;
/**
 * The stdio read buffer of `diffpanel mcp`. The SDK closes the connection above it, so it is well over the base64
 * allowance: an oversize `add_assets` call up to this size gets `too_large` and the session stays usable.
 */
export const MCP_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
// A flat character class, so a multi-megabyte string is checked without backtracking; length and padding are checked apart.
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;

/** Checks the whole call against the base64 allowance before any entry is decoded, then decodes each inline entry. */
function prepareAssetInputs(files: readonly AssetFileInput[]): Map<number, Buffer | AssetFailure> {
  let totalRawChars = 0;
  let totalDecodedBytes = 0;
  const cleaned = new Map<number, string>();
  for (let index = 0; index < files.length; index += 1) {
    const entry = files[index]!;
    if ("path" in entry) {
      if (!entry.path.isWellFormed() || !entry.path.trim() || entry.path.includes("\0") || !isAbsolute(entry.path)) {
        throw new DiffpanelToolError("invalid_request", `files[${index}].path must be an absolute file path.`);
      }
      continue;
    }
    if (!entry.name.isWellFormed() || !entry.name.trim()) {
      throw new DiffpanelToolError("invalid_request", `files[${index}].name must be non-blank text.`);
    }
    totalRawChars += entry.base64.length;
    // Bounds the copies below; the decoded total after removing line breaks is the limit.
    if (totalRawChars > MAX_CALL_BASE64_CHARS) {
      throw new DiffpanelToolError("too_large", `Base64 payload exceeds the ${MAX_ASSET_BYTES}-byte per-call limit.`, {
        limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: Math.floor((totalRawChars * 3) / 4) },
      });
    }
    const text = entry.base64.replace(/[\r\n]/g, "");
    const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    totalDecodedBytes += Math.max(0, Math.floor((text.length * 3) / 4) - padding);
    if (totalDecodedBytes > MAX_ASSET_BYTES) {
      throw new DiffpanelToolError("too_large", `Base64 payload is ${totalDecodedBytes} bytes; the limit is ${MAX_ASSET_BYTES} bytes per call.`, {
        limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: totalDecodedBytes },
      });
    }
    cleaned.set(index, text);
  }

  const decoded = new Map<number, Buffer | AssetFailure>();
  for (const [index, text] of cleaned) {
    if (text.length === 0 || text.length % 4 !== 0 || !BASE64_CHARS.test(text)) {
      decoded.set(index, { code: "invalid-base64", message: "Expected valid base64 image data." });
      continue;
    }
    const bytes = Buffer.from(text, "base64");
    decoded.set(index, bytes.toString("base64") === text ? bytes
      : { code: "invalid-base64", message: "Expected canonical base64 image data." });
  }
  return decoded;
}

// `$.items[0].title: Required` is path `$.items[0].title`, rule `Required`. A key with unusual characters is quoted.
const ISSUE = /^(\$(?:\.[A-Za-z_$][\w$]*|\[\d+\]|\["(?:[^"\\]|\\.)*"\])*): ([\s\S]*)$/;

function issue(line: string): { path: string; rule: string } {
  const match = ISSUE.exec(line);
  return match ? { path: match[1]!, rule: match[2]! } : { path: "$", rule: line };
}

function validatedReviewRequest(value: unknown): ReviewRequest {
  const validation = validateReviewRequest(value);
  if (!validation.valid) {
    const issues = validation.errors.map(issue);
    throw new DiffpanelToolError("invalid_request", `The request is not a valid diffpanel.review/1: ${validation.errors.join("; ")}`, { issues });
  }
  return validation.request;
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

  server.registerTool("add_assets", {
    title: "Add screenshot assets",
    description: "Stores PNG, JPEG or WebP images in the local Diffpanel library and returns their sha256 refs and records, " +
      "in the same shape as `diffpanel assets add --json`: `added` and `failed` (a file that is refused is named with its error; the others are still added). " +
      "Each entry in `files` is either `{ path }` with an absolute path or `{ name, base64 }`; the base64 entries of one call decode to at most 10 MB together.",
    inputSchema: {
      files: z.array(assetFileInput).min(1).describe("Images to store: `{ path }` for a local file (absolute path), or `{ name, base64 }` for inline bytes."),
    },
  }, ({ files }) => run(context, async () => {
    const prepared = prepareAssetInputs(files);
    const added: Array<AddedFile | { name: string; created: boolean; asset: AssetRecord }> = [];
    const failed: Array<FailedFile | { name: string; error: AssetFailure }> = [];
    const store = await AssetStore.open(context.home ?? defaultDiffpanelHome());
    try {
      for (let index = 0; index < files.length; index += 1) {
        const entry = files[index]!;
        if ("path" in entry) {
          const path = await realpath(entry.path).catch(() => entry.path);
          try {
            const { created, asset } = await store.addFile(path);
            added.push({ path, created, asset });
          } catch (error) {
            failed.push({ path, error: describeFailure(error) });
          }
          continue;
        }
        const bytes = prepared.get(index)!;
        if (!Buffer.isBuffer(bytes)) {
          failed.push({ name: entry.name, error: bytes });
          continue;
        }
        try {
          const { created, asset } = await store.addBytes(bytes);
          added.push({ name: entry.name, created, asset });
        } catch (error) {
          failed.push({ name: entry.name, error: describeFailure(error) });
        }
      }
    } finally {
      store.close();
    }
    return { added, failed };
  }));

  server.registerTool("publish_review", {
    title: "Publish a review",
    description: "Validates a diffpanel.review/1 request, stores it as the review's next revision and returns its local URL. " +
      "An optional devrollVerdict adds an informational report when a decision cites the same Git repository and full commit. " +
      "Each revision drops a carried-forward generated Devroll report unless you supply a fresh devrollVerdict to replace it. " +
      "Decisions the owner already made on items that did not change carry over; clearedItemIds lists decided items the new revision reset. " +
      "Post the URL where the ask lives. A validation failure lists each JSON path and rule; missing screenshot refs fail with asset_missing and their JSON paths; " +
      "a revision that is not higher than the stored one fails with revision_not_newer.",
    inputSchema: {
      request: z.unknown().meta({ type: "object", description: "The diffpanel.review/1 request." }),
      devrollVerdict: z.unknown().optional().meta({ type: "object", description: "The devroll.verdict/1 object from Devroll review JSON's diffpanel field." }),
    },
  }, ({ request, devrollVerdict }) => run(context, async () => {
    const original = validatedReviewRequest(devrollVerdict === undefined && request && typeof request === "object"
      && "items" in request && Array.isArray(request.items)
      ? { ...request, items: request.items.filter(item => !isGeneratedDevrollReport(item)) }
      : request);
    const publication = devrollVerdict === undefined ? original : validatedReviewRequest({
      ...original,
      items: [...original.items.filter(item => !isGeneratedDevrollReport(item)), verdictItem(devrollVerdict, original)],
    });
    const { reviewId: id, revision } = publication;
    apiReviewId(id);
    const prior = await find(id);
    if (prior && revision <= prior.decisions.revision) {
      throw new DiffpanelToolError("revision_not_newer", `Revision ${revision} is not higher than the stored revision ${prior.decisions.revision}.`);
    }
    const published = await recode({
      invalid_revision: ["revision_not_newer", "The revision is not higher than the stored revision."],
      revision_conflict: ["revision_not_newer", "The revision is not higher than the stored revision."],
    }, () => client.request("POST", "/api/reviews", publication)) as { snapshot: string; url: string; apiUrl: string };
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
