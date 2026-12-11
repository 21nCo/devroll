/// <reference lib="es2024.string" />
import {
  DaemonHttpError, decodeUtf8, invalidRequest, mediaType, notFound, readBody, sendEmpty, sendJson,
  type LocalDaemonInfo, type LocalRouteContext, type RouteMatch,
} from "@devroll/local-daemon";
import { ReviewStoreError, type ReviewStore, type StoredDecisionOperation } from "@diffpanel/storage/reviews";
import { streamReviewEvents } from "./events.js";

const MAX_BODY_BYTES = 2_100_000;
const actions = [
  "decide", "change", "clear", "accept-rest", "submit", "reopen", "refresh", "progress", "replies", "events",
] as const;

type ReviewAction = typeof actions[number];
type ApiRoute = "list" | "publish" | "get" | ReviewAction;
export type ReviewRoute = ApiRoute | "stop" | "page" | "asset";
type Context = LocalRouteContext<LocalDaemonInfo>;
type Body = Record<string, unknown>;

function methodRoute(
  method: string, methods: Readonly<Record<string, ReviewRoute>>, params = {},
): RouteMatch<ReviewRoute> {
  const name = Object.hasOwn(methods, method) ? methods[method] : undefined;
  return name ? { kind: "found", name, params } : { kind: "method_not_allowed", allow: Object.keys(methods) };
}

export function matchRoute(method: string, path: string): RouteMatch<ReviewRoute> {
  if (path === "/shutdown") return methodRoute(method, { POST: "stop" });
  if (path === "/" || /^\/r\/[^/]+$/.test(path)) return methodRoute(method, { GET: "page", HEAD: "page" });
  if (path.startsWith("/assets/")) return methodRoute(method, { GET: "asset", HEAD: "asset" }, { path });
  if (path === "/api/reviews") return methodRoute(method, { GET: "list", POST: "publish" });
  const match = /^\/api\/reviews\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (!match?.[1]) return { kind: "not_found" };
  const [, reviewId, action] = match;
  const params = { reviewId };
  if (!action) return methodRoute(method, { GET: "get" }, params);
  const route = actions.find((name) => name === action);
  if (!route) return { kind: "not_found" };
  if (route === "events") return methodRoute(method, { GET: route }, params);
  if (route === "progress" || route === "replies") return methodRoute(method, { GET: route, POST: route }, params);
  return methodRoute(method, { POST: route }, params);
}

// URL parsers normalize dot segments, including percent-encoded dots. Escape the two
// special IDs with a marker, and escape IDs beginning with the marker for a round trip.
export function reviewPath(reviewId: string): string {
  const segment = reviewId === "." || reviewId === ".." || reviewId.startsWith("~") ? `~${reviewId}` : reviewId;
  return `/r/${encodeURIComponent(segment)}`;
}

function decodeReviewId(segment: string): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw invalidRequest("Invalid review ID encoding");
  }
  return id === "~." || id === "~.." || id.startsWith("~~") ? id.slice(1) : id;
}

function integer(value: unknown, field: string, minimum = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw invalidRequest(`${field} must be an integer of at least ${minimum}`);
  }
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.isWellFormed()) throw invalidRequest(`${field} must be text`);
  return value;
}

function searchInteger(raw: string, field: string, minimum = 1): number {
  if (!/^\d+$/.test(raw)) throw invalidRequest(`Invalid ${field}`);
  return integer(Number(raw), field, minimum);
}

async function readJson(request: Context["request"]): Promise<Body> {
  if (mediaType(request) !== "application/json") throw invalidRequest("Expected application/json", 415);
  const input = decodeUtf8(await readBody(request, MAX_BODY_BYTES), "Request body");
  let body: unknown;
  try {
    body = JSON.parse(input);
  } catch {
    throw invalidRequest("Invalid JSON body");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("Expected a JSON object");
  return body as Body;
}

function operation(route: Exclude<ReviewAction, "events" | "progress" | "replies" | "refresh">, body: Body): StoredDecisionOperation {
  switch (route) {
    case "decide":
    case "change":
      return {
        type: route, itemId: text(body.itemId, "itemId"), actionId: text(body.actionId, "actionId"),
        comment: body.comment === undefined ? undefined : text(body.comment, "comment"),
        decidedAt: new Date().toISOString(),
      };
    case "clear": return { type: route, itemId: text(body.itemId, "itemId") };
    case "accept-rest": return { type: route, decidedAt: new Date().toISOString() };
    case "submit": return { type: route, submittedAt: new Date().toISOString() };
    case "reopen": return { type: route };
  }
}

function reviewError(reason: string, message = reason): DaemonHttpError {
  const code = reason.replaceAll("-", "_");
  switch (reason) {
    case "review-not-found":
    case "unknown-item": return new DaemonHttpError(404, code, message);
    case "invalid-revision":
    case "revision-conflict":
    case "review-submitted":
    case "review-open":
    case "already-decided":
    case "not-decided":
    case "stale-decision": return new DaemonHttpError(409, code, message);
    default: return new DaemonHttpError(400, code, message);
  }
}

export async function handleReviewRoute(route: ApiRoute, context: Context, store: ReviewStore, shutdown: AbortSignal) {
  try {
    await dispatch(route, context, store, shutdown);
  } catch (error) {
    if (error instanceof ReviewStoreError) throw reviewError(error.code, error.message);
    throw error;
  }
}

async function dispatch(route: ApiRoute, { request, response, url, params, headers, info }: Context, store: ReviewStore, shutdown: AbortSignal) {
  if (route === "list") {
    const state = url.searchParams.get("state");
    if (state !== null && state !== "open" && state !== "submitted") throw invalidRequest("Invalid review state");
    return sendJson(response, 200, await store.listReviews(state ?? undefined), headers);
  }
  if (route === "publish") {
    const publication = await store.publish(await readJson(request));
    return sendJson(response, 200, {
      ...publication, url: `http://${info.host}:${info.port}${reviewPath(publication.reviewId)}`,
    }, headers);
  }
  const reviewId = decodeReviewId(params.reviewId!);
  if (request.method === "GET") {
    const rawRevision = url.searchParams.get("revision");
    if (route === "events") {
      const rawCursor = request.headers["last-event-id"] ?? url.searchParams.get("cursor");
      if (typeof rawCursor !== "string" && rawCursor !== null) throw invalidRequest("Invalid event cursor");
      const cursor = rawCursor === null ? 0 : searchInteger(rawCursor, "event cursor", 0);
      if (!await store.getReview(reviewId)) throw notFound();
      return streamReviewEvents(response, headers, store, reviewId, cursor, shutdown);
    }
    const review = await store.getReview(reviewId, rawRevision === null ? undefined : searchInteger(rawRevision, "revision"));
    if (!review) throw notFound();
    const value = route === "progress" ? review.progress : route === "replies" ? review.replies : review;
    return sendJson(response, 200, value, headers);
  }

  const body = await readJson(request);
  const revision = integer(body.revision, "revision");
  switch (route) {
    case "refresh":
      await store.requestRefresh(reviewId, revision, body.itemId == null ? null : text(body.itemId, "itemId"));
      return sendEmpty(response, 204, headers);
    case "progress": {
      const { status } = body;
      if (status !== "working" && status !== "applied") throw invalidRequest("Invalid progress status");
      await store.setProgress(reviewId, revision, text(body.itemId, "itemId"),
        integer(body.decisionCursor, "decisionCursor", 0), status, body.note == null ? null : text(body.note, "note"));
      return sendEmpty(response, 204, headers);
    }
    case "replies":
      return sendJson(response, 201, await store.reply(reviewId, revision,
        text(body.itemId, "itemId"), text(body.text, "text")), headers);
    case "get":
    case "events":
      throw notFound();
    default: {
      const result = await store.applyDecision(reviewId, revision, operation(route, body));
      if (!result.ok) throw reviewError(result.reason);
      return sendJson(response, 200, result.decisions, headers);
    }
  }
}
