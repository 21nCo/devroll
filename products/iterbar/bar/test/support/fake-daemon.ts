import { createHash } from "node:crypto";
import type { Page, Request, WebSocketRoute } from "@playwright/test";
import { feedbackDraftSchema, SCHEMA_VERSION, type DaemonEvent, type Feedback, type FeedbackDraft, type SlotReport } from "@iterbar/core";

/** Counts a batch's comments as the store does: copies share their index and count once; unindexed ones count each. */
function batchComments(records: readonly Feedback[]): number {
  const indexed = records.filter((record) => record.batchIndex !== undefined);
  return new Set(indexed.map((record) => record.batchIndex)).size + records.length - indexed.length;
}

export const FAKE_TOKEN = "0123456789abcdef".repeat(4);

let nextPort = 47_100;

/** The records a daemon has stored: share one between two fake daemons for one store served by a restarted daemon. */
export interface FakeStore {
  records: Feedback[];
  /** How many comments were stored in it, which numbers their ids, so two daemons sharing it never repeat one. */
  stored: number;
}

/** An empty {@link FakeStore}. */
export function fakeStore(): FakeStore {
  return { records: [], stored: 0 };
}

export interface FakeDaemon {
  readonly url: string;
  readonly token: string;
  /** What `GET /feedback` returns. */
  items: Feedback[];
  /** `401` makes every request (and the socket) fail as with a wrong token. */
  rejectToken: boolean;
  readonly requests: { method: string; path: string; search: string; authorization: string | undefined }[];
  /** The `attemptId` of every comment posted, refused ones included, in order (`null` for none). */
  readonly attempts: (string | null)[];
  /** The item each stored attempt became: a later post of the same attempt is answered with it, as the daemon does. */
  readonly attempted: Map<string, Feedback>;
  /** Every `POST /feedback/:feedbackId/replies` body, in order, refused ones included. */
  readonly replyPosts: { feedbackId: string; body: unknown }[];
  /** A status to answer `POST /feedback/:feedbackId/replies` with after storing the reply, as when the daemon fails late. */
  failReplyAfterStore: number | null;
  /** While set, `POST /feedback/:feedbackId/replies` (already in `replyPosts`) waits for it before it is answered. */
  holdReply: Promise<void> | null;
  /** Every `POST /batches/:batchId/size`, in order. */
  readonly batchSizes: { batchId: string; size: number }[];
  readonly slotReports: SlotReport[];
  /** How many `POST /shutdown` requests arrived. */
  shutdowns: number;
  /** When true, `GET /slots` fails with a 500. */
  failSlots: boolean;
  /**
   * Every `POST /feedback`: the parsed draft, the screenshot and evidence parts' bytes, if sent, and when it arrived
   * (`Date.now()`, before any hold).
   */
  readonly posts: { draft: FeedbackDraft; screenshot: Buffer | null; evidence: Buffer | null; receivedAt: number }[];
  /** A status to answer `POST /feedback` with instead of storing it. */
  failFeedback: number | null;
  /** While set, `POST /feedback` (already in `requests`) waits for it before it is stored and answered. */
  holdFeedback: Promise<void> | null;
  /** When set, `POST /feedback` is stored and then the connection drops without an answer. */
  dropFeedbackAnswer: boolean;
  /** Like {@link dropFeedbackAnswer}, for the comment with this text only. */
  dropFeedbackAnswerText: string | null;
  /** A 5xx status to answer `POST /feedback` with after storing it, as when the daemon fails after its write. */
  failFeedbackAfterStore: number | null;
  /** When set, `POST /feedback` of a comment with this text is refused with `409`. */
  failFeedbackText: string | null;
  /** When set, stored feedback loses its batch fields, as with a daemon from before batches. */
  dropBatch: boolean;
  /**
   * Every comment this daemon stored, for `GET /feedback?batchId=` and the check of a draft's `batchContinues`; a
   * delete removes from it. Unlike {@link items}, a stored comment is always in it.
   */
  readonly store: FakeStore;
  /** A status to answer `GET /feedback?batchId=` with instead of the batch. */
  failBatchLookup: number | null;
  /** When true, `POST /batches/:batchId/size` fails with a 500 (the request is still logged). */
  failBatchSize: boolean;
  /** When true, `GET /feedback?batchId=` lists nothing, as if what the store holds were still arriving. */
  lookupMisses: boolean;
  readonly sockets: WebSocketRoute[];
  readonly closedSockets: WebSocketRoute[];
  send(event: DaemonEvent | string): void;
}

/** The error body the fake daemon refuses or fails a `POST /feedback` with, by status. */
const FEEDBACK_ERRORS: Readonly<Record<number, { code: string; message: string }>> = {
  409: { code: "store_locked", message: "The store is locked" },
  500: { code: "internal", message: "The store is unavailable" },
  503: { code: "internal", message: "The store is unavailable" },
};

/**
 * A daemon answered by Playwright routes: `GET` and `DELETE /feedback`, `POST /feedback`, `POST /feedback/:id/status`, `POST /feedback/:id/replies`, `POST /batches/:id/size`,
 * `DELETE /feedback/:id`, `GET /info`, `POST /shutdown`, `GET` and `POST /slots`, and the `/events` WebSocket.
 */
export async function fakeDaemon(
  page: Page,
  origin: string,
  items: Feedback[] = [],
  options: { readonly socket?: boolean; readonly store?: FakeStore } = {},
): Promise<FakeDaemon> {
  const port = nextPort++;
  const url = `http://127.0.0.1:${port}`;
  const cors = { "access-control-allow-origin": origin };
  const daemon: FakeDaemon = {
    url,
    token: FAKE_TOKEN,
    items,
    rejectToken: false,
    requests: [],
    attempts: [],
    attempted: new Map(),
    replyPosts: [],
    failReplyAfterStore: null,
    holdReply: null,
    batchSizes: [],
    slotReports: [],
    shutdowns: 0,
    failSlots: false,
    posts: [],
    failFeedback: null,
    holdFeedback: null,
    dropFeedbackAnswer: false,
    dropFeedbackAnswerText: null,
    failFeedbackAfterStore: null,
    dropBatch: false,
    store: options.store ?? fakeStore(),
    failBatchLookup: null,
    failBatchSize: false,
    lookupMisses: false,
    failFeedbackText: null,
    sockets: [],
    closedSockets: [],
    send(event) {
      const data = typeof event === "string" ? event : JSON.stringify(event);
      for (const socket of daemon.sockets) socket.send(data);
    },
  };
  await page.route(`${url}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: { ...cors, "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "authorization, content-type" },
      });
      return;
    }
    const authorization = await request.headerValue("authorization") ?? undefined;
    daemon.requests.push({ method: request.method(), path, search: new URL(request.url()).search, authorization });
    if (daemon.rejectToken || authorization !== `Bearer ${FAKE_TOKEN}`) {
      await route.fulfill({
        status: 401, headers: cors, contentType: "application/json",
        body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "unauthorized", message: "bad token" } }),
      });
      return;
    }
    const batchId = new URL(request.url()).searchParams.get("batchId");
    if (request.method() === "GET" && path === "/feedback" && batchId !== null) {
      if (daemon.failBatchLookup !== null) {
        await route.fulfill({ status: daemon.failBatchLookup, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "internal", message: "The store is unavailable" } }) });
        return;
      }
      const items = daemon.lookupMisses ? [] : daemon.store.records.filter((record) => record.batchId === batchId);
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, items }) });
      return;
    }
    if (request.method() === "GET" && path === "/feedback") {
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, items: daemon.items }) });
      return;
    }
    if (request.method() === "POST" && path === "/feedback") {
      const receivedAt = Date.now();
      if (daemon.holdFeedback) await daemon.holdFeedback;
      const fail = async (status: number): Promise<void> => {
        const error = FEEDBACK_ERRORS[status] ?? { code: status < 500 ? "invalid_request" : "internal", message: `Failed with ${status}` };
        await route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error }) });
      };
      const post = daemon.failFeedback === null ? { ...(await readFeedbackPost(request)), receivedAt } : null;
      if (post) daemon.attempts.push(post.draft.attemptId ?? null);
      const refusal = post === null ? daemon.failFeedback : refusalFor(daemon, post.draft);
      if (refusal !== null || post === null) {
        await fail(refusal ?? 409);
        return;
      }
      // Checked as the daemon does, against the store at the write: the batch's comment must still be in it.
      const continues = post.draft.batchContinues;
      if (continues !== undefined && !daemon.store.records.some((record) => record.id === continues && record.batchId === post.draft.batchId)) {
        await route.fulfill({
          status: 409, headers: cors, contentType: "application/json",
          body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "batch_changed", message: `Batch ${post.draft.batchId} cannot continue here` } }),
        });
        return;
      }
      // As the daemon does, only while that item is still in the store, and as it is there now (a size update may
      // have rewritten it since).
      const earlier = post.draft.attemptId === undefined ? undefined : daemon.attempted.get(post.draft.attemptId);
      const current = earlier && daemon.store.records.find((record) => record.id === earlier.id);
      if (current) {
        await route.fulfill({ status: 201, headers: cors, contentType: "application/json", body: JSON.stringify(current) });
        return;
      }
      daemon.posts.push(post);
      const stored = storedFeedback(post.draft, post.screenshot, ++daemon.store.stored, daemon.dropBatch, post.evidence);
      daemon.store.records.push(stored);
      if (post.draft.attemptId !== undefined) daemon.attempted.set(post.draft.attemptId, stored);
      // Stored, but neither answered nor announced: only a listing shows it.
      const drop = daemon.dropFeedbackAnswer || daemon.dropFeedbackAnswerText === post.draft.text;
      if (daemon.failFeedbackAfterStore !== null || drop) daemon.items = [stored, ...daemon.items];
      if (daemon.failFeedbackAfterStore !== null) {
        await fail(daemon.failFeedbackAfterStore);
        return;
      }
      if (drop) {
        await route.abort("connectionreset");
        return;
      }
      await route.fulfill({ status: 201, headers: cors, contentType: "application/json", body: JSON.stringify(stored) });
      return;
    }
    const statusPath = /^\/feedback\/([^/]+)\/status$/.exec(path);
    if (request.method() === "POST" && statusPath) {
      const item = daemon.items.find((each) => each.id === statusPath[1]);
      if (!item) {
        await route.fulfill({ status: 404, headers: cors });
        return;
      }
      const { status } = request.postDataJSON() as { status: Feedback["status"] };
      const updated = { ...item, status, updatedAt: new Date(Date.parse(item.updatedAt) + 1000).toISOString() };
      daemon.items = daemon.items.map((each) => (each.id === item.id ? updated : each));
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify(updated) });
      return;
    }
    const replyPath = /^\/feedback\/([^/]+)\/replies$/.exec(path);
    if (request.method() === "POST" && replyPath) {
      const body = request.postDataJSON() as { author?: { kind?: string; name?: string | null }; text?: unknown };
      daemon.replyPosts.push({ feedbackId: replyPath[1]!, body });
      if (daemon.holdReply) await daemon.holdReply;
      const item = daemon.items.find((each) => each.id === replyPath[1]);
      if (!item) {
        await route.fulfill({ status: 404, headers: cors });
        return;
      }
      // Refused like the daemon's reply schema: blank text is an invalid request, and nothing is stored.
      if (typeof body.text !== "string" || body.text.trim().length === 0 || (body.author?.kind !== "user" && body.author?.kind !== "agent")) {
        await route.fulfill({ status: 400, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "invalid_request", message: "Invalid reply request" } }) });
        return;
      }
      const updatedAt = new Date(Date.parse(item.updatedAt) + 1000).toISOString();
      const reply = { id: `reply-${item.replies.length + 1}`, author: { kind: body.author!.kind as "user" | "agent", name: body.author!.name ?? null }, text: body.text, createdAt: updatedAt };
      const updated: Feedback = { ...item, replies: [...item.replies, reply], updatedAt };
      daemon.items = daemon.items.map((each) => (each.id === item.id ? updated : each));
      if (daemon.failReplyAfterStore !== null) {
        await route.fulfill({ status: daemon.failReplyAfterStore, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "internal", message: "The store is unavailable" } }) });
        return;
      }
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify(updated) });
      return;
    }
    const sizePath = /^\/batches\/([^/]+)\/size$/.exec(path);
    if (request.method() === "POST" && sizePath) {
      const { size } = request.postDataJSON() as { size: number };
      daemon.batchSizes.push({ batchId: sizePath[1]!, size });
      const failure = !Number.isInteger(size) || size < 1 || size > 1000
          ? { status: 400, code: "invalid_request", message: "A batch size is a whole number from 1 to 1000" }
        : daemon.failBatchSize ? { status: 500, code: "internal", message: "The store is unavailable" }
        : !daemon.store.records.some((record) => record.batchId === sizePath[1])
          ? { status: 404, code: "not_found", message: `No feedback in batch ${sizePath[1]}` }
        : batchComments(daemon.store.records.filter((record) => record.batchId === sizePath[1])) > size
          ? { status: 409, code: "batch_changed", message: `Batch ${sizePath[1]} holds more comments` }
        : null;
      if (failure) {
        await route.fulfill({ status: failure.status, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: failure.code, message: failure.message } }) });
        return;
      }
      // As the daemon does: every comment of the batch that carries a size, rewritten or already at it.
      const sized: Feedback[] = [];
      daemon.store.records = daemon.store.records.map((record) => {
        if (record.batchId !== sizePath[1] || record.batchSize === undefined) return record;
        const updated = record.batchSize === size ? record : { ...record, batchSize: size };
        sized.push(updated);
        return updated;
      });
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify(sized) });
      return;
    }
    const itemPath = /^\/feedback\/([^/]+)$/.exec(path);
    if (request.method() === "DELETE" && itemPath) {
      daemon.store.records = daemon.store.records.filter((each) => each.id !== itemPath[1]);
      const before = daemon.items.length;
      daemon.items = daemon.items.filter((each) => each.id !== itemPath[1]);
      await route.fulfill({ status: daemon.items.length < before ? 204 : 404, headers: cors });
      return;
    }
    if (request.method() === "DELETE" && path === "/feedback") {
      const deleted = daemon.items.length;
      for (const item of daemon.items) daemon.send({ schemaVersion: SCHEMA_VERSION, type: "feedback.deleted", feedbackId: item.id });
      daemon.items = [];
      daemon.store.records = [];
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, deleted, failed: 0, leftover: 0 }) });
      return;
    }
    if (request.method() === "GET" && path === "/info") {
      await route.fulfill({
        status: 200, headers: cors, contentType: "application/json",
        body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, pid: 4242, startedAt: "2026-01-01T00:00:00.000Z", projectRoot: "/work/shop", feedbackDirectory: "/work/shop/.iterbar/feedback" }),
      });
      return;
    }
    if (request.method() === "POST" && path === "/shutdown") {
      daemon.shutdowns += 1;
      await route.fulfill({ status: 202, headers: cors });
      for (const socket of daemon.sockets) socket.close();
      return;
    }
    if (request.method() === "GET" && path === "/slots") {
      if (daemon.failSlots) {
        await route.fulfill({ status: 500, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code: "internal", message: "The store is unavailable" } }) });
        return;
      }
      // The latest report per page, as the daemon keeps them.
      const pages = new Map<string, SlotReport>();
      for (const report of daemon.slotReports) pages.set(report.pageUrl, report);
      await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, pages: [...pages.values()] }) });
      return;
    }
    if (request.method() === "POST" && path === "/slots") {
      daemon.slotReports.push(JSON.parse(request.postData() ?? "null") as SlotReport);
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    await route.fulfill({ status: 404, headers: cors });
  });
  // Without a socket route the browser connects for real, finds nothing listening, and the socket never opens.
  if (options.socket === false) return daemon;
  await page.routeWebSocket(`ws://127.0.0.1:${port}/events`, (socket) => {
    daemon.sockets.push(socket);
    socket.onClose(() => {
      daemon.sockets.splice(daemon.sockets.indexOf(socket), 1);
      daemon.closedSockets.push(socket);
    });
  });
  return daemon;
}

/** Reads a multipart `POST /feedback` as the daemon does: a `feedback` JSON part and optional `screenshot` and `evidence` files. */
async function readFeedbackPost(request: Request): Promise<{ draft: FeedbackDraft; screenshot: Buffer | null; evidence: Buffer | null }> {
  const body = request.postDataBuffer() ?? Buffer.alloc(0);
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": await request.headerValue("content-type") ?? "" } }).formData();
  const part = form.get("feedback");
  const text = typeof part === "string" ? part : await part?.text();
  const draft = feedbackDraftSchema.parse(JSON.parse(text ?? "null"));
  const screenshot = form.get("screenshot");
  const evidence = form.get("evidence");
  return {
    draft,
    screenshot: screenshot instanceof Blob ? Buffer.from(await screenshot.arrayBuffer()) : null,
    evidence: evidence instanceof Blob ? Buffer.from(await evidence.arrayBuffer()) : null,
  };
}

/** The status a `POST /feedback` of `draft` is refused with, from {@link FakeDaemon.failFeedbackText}, or `null`. */
function refusalFor(daemon: FakeDaemon, draft: FeedbackDraft): number | null {
  return daemon.failFeedbackText !== null && draft.text === daemon.failFeedbackText ? 409 : null;
}

function storedFeedback(draft: FeedbackDraft, screenshot: Buffer | null, index: number, dropBatch = false, evidence: Buffer | null = null): Feedback {
  // A stored item keeps the draft's evidence window in its evidence reference.
  const content: Partial<FeedbackDraft> = { ...draft };
  delete content.evidenceWindow;
  // Only checked, never stored.
  delete content.batchContinues;
  delete content.attemptId;
  // A daemon from before batches drops their fields.
  if (dropBatch) {
    delete content.batchId;
    delete content.batchSize;
    delete content.batchIndex;
  }
  const at = new Date().toISOString();
  return {
    ...content,
    id: `posted-${index}`,
    screenshot: screenshot && {
      id: `shot-${index}`, kind: "screenshot", mediaType: "image/png", byteLength: screenshot.byteLength,
      sha256: createHash("sha256").update(screenshot).digest("hex"),
    },
    evidence: evidence && draft.evidenceWindow ? {
      window: draft.evidenceWindow,
      attachment: {
        id: `evidence-${index}`, kind: "evidence", mediaType: "application/json", byteLength: evidence.byteLength,
        sha256: createHash("sha256").update(evidence).digest("hex"),
      },
    } : null,
    replies: [],
    status: "open",
    createdAt: at,
    updatedAt: at,
  } as Feedback;
}

let sequence = 0;

/** A stored comment, valid against the v1 feedback schema. */
export function comment(text: string, overrides: Partial<Feedback> = {}): Feedback {
  sequence += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 0, sequence)).toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    id: `fb-${sequence}`,
    kind: "comment",
    text,
    pageUrl: "http://127.0.0.1/page",
    target: null,
    activeVariants: [],
    screenshotUnavailableReason: null,
    screenshot: null,
    evidence: null,
    replies: [],
    status: "open",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  } as Feedback;
}
