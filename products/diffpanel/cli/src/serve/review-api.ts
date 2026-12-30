/// <reference lib="es2024.string" />
import {
  daemonOrigin, DaemonHttpError, decodeUtf8, invalidRequest, mediaType, notFound, OPEN_PATH, PROOF_PATH, readBody, sendEmpty, sendJson,
  type LocalDaemonInfo, type LocalRouteContext, type RouteMatch,
} from "@devroll/local-daemon";
import type { ConfirmedDecision } from "diffpanel";
import { z } from "zod";
import {
  ReviewStoreError, type BackupStep, type ReviewStore, type StoredDecisionOperation,
} from "@diffpanel/storage/reviews";
import { createRouter, type HttpMethod, type Route } from "@superfunctions/http";
import { checkBases } from "../basis/combine.js";
import { exportAndNotify, exportOnSubmit } from "../export/backup.js";
import { DownloadPairs } from "../export/download-pairs.js";
import { buildExport, ExportError, type BuiltExport, type ExportScreenshotRead, type ExportServices } from "../export/export.js";
import { freshnessOf, type ItemBasisCheck } from "../basis/git-basis.js";
import { folderLookup, handleHostRoute, hostRoutes, type HostServices, type HostRoute } from "../host/api.js";
import { assetRoutes, handleAssetRoute, isAssetRoute, type AssetRoute } from "./assets-route.js";
import { streamReviewEvents } from "./events.js";

const MAX_BODY_BYTES = 2_100_000;
// Keep room in the HTTP header budget for the route, credentials and client headers.
const MAX_ENCODED_REVIEW_ID_BYTES = 8 * 1024;
const collectionPath = "/api/reviews";
const reviewEndpoint = `${collectionPath}/:reviewId`;
const seriesEndpoint = "/api/series/:seriesId";
const assetEndpoint = "/assets/_";
export const ASK_PATH = "/open-here";
// The "-confirmed" addresses require the owner's confirmation. An older daemon ignores confirmation fields it does
// not know, but refuses an address it does not know.
const actions = [
  "decide", "change", "clear", "accept-rest", "accept-rest-confirmed", "submit", "submit-confirmed", "reopen", "recheck", "refresh", "progress", "replies", "events",
  "read-report", "acknowledge-report", "unacknowledge-report", "ask-decision", "withdraw-decision-ask", "backup-status",
] as const;

type ReviewAction = typeof actions[number];
type ArchiveRoute = "archive-review" | "unarchive-review" | "archive-series" | "unarchive-series";
type ApiRoute = "list" | "publish" | "get" | "series" | ArchiveRoute | "download-export" | "write-export" | HostRoute | AssetRoute | ReviewAction;
export type AccessRoute = "open" | "prove" | "ask" | "page-state" | "keep";
export type ReviewRoute = ApiRoute | AccessRoute | "stop" | "page" | "asset";
type Context = LocalRouteContext<LocalDaemonInfo>;
type Body = Record<string, unknown>;

function endpoint(name: ReviewRoute, method: HttpMethod, path: string): Route & { name: ReviewRoute } {
  return {
    name, method, path, decodeParams: false,
    handler() {
      throw new Error("The local daemon dispatches Diffpanel routes");
    },
  };
}

const router = createRouter({
  routes: [
    endpoint("stop", "POST", "/shutdown"),
    endpoint("open", "POST", OPEN_PATH),
    endpoint("prove", "GET", `${PROOF_PATH}/:value`),
    endpoint("ask", "POST", ASK_PATH),
    endpoint("page-state", "GET", "/api/page"),
    endpoint("keep", "PUT", "/api/page"),
    ...["/", "/r/:reviewId", "/r/:reviewId/r/:itemId", "/r/:reviewId/r/:itemId/a/:anchor", "/schema", "/archive"]
      .flatMap((path) => [endpoint("page", "GET", path), endpoint("page", "HEAD", path)]),
    endpoint("asset", "GET", assetEndpoint),
    endpoint("asset", "HEAD", assetEndpoint),
    ...[...hostRoutes, ...assetRoutes].map(({ name, method, path }) => endpoint(name, method, path)),
    endpoint("list", "GET", collectionPath),
    endpoint("publish", "POST", collectionPath),
    endpoint("get", "GET", reviewEndpoint),
    endpoint("series", "GET", seriesEndpoint),
    endpoint("archive-series", "POST", `${seriesEndpoint}/archive`),
    endpoint("unarchive-series", "POST", `${seriesEndpoint}/unarchive`),
    endpoint("archive-review", "POST", `${reviewEndpoint}/archive`),
    endpoint("unarchive-review", "POST", `${reviewEndpoint}/unarchive`),
    endpoint("download-export", "GET", `${reviewEndpoint}/export`),
    endpoint("write-export", "POST", `${reviewEndpoint}/export`),
    ...actions.flatMap((action) => {
      const path = `${reviewEndpoint}/${action}`;
      if (action === "events") return [endpoint(action, "GET", path)];
      if (action === "progress" || action === "replies") return [endpoint(action, "GET", path), endpoint(action, "POST", path)];
      return [endpoint(action, "POST", path)];
    }),
  ],
});
const routeMethods = [...new Set(router.getRoutes().map((route) => route.method))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function matchRoute(method: string, path: string): RouteMatch<ReviewRoute> {
  // The router has single-segment parameters. The asset handler validates the full subtree path.
  const target = path.startsWith("/assets/") ? assetEndpoint : path;
  if (target !== "/" && target.endsWith("/")) return { kind: "not_found" };
  const match = router.match(method, target);
  if (match) {
    const { name } = match.route as ReturnType<typeof endpoint>;
    return { kind: "found", name, params: name === "asset" ? { path } : match.params };
  }
  const allow = routeMethods.filter((candidate) => router.match(candidate, target) !== null);
  return allow.length ? { kind: "method_not_allowed", allow } : { kind: "not_found" };
}

// URL parsers normalize dot segments, including percent-encoded dots. Escape the two
// special IDs with a marker, and escape IDs beginning with the marker for a round trip.
function encodePageReviewId(id: string): string {
  return encodeURIComponent(id === "." || id === ".." || id.startsWith("~") ? `~${id}` : id);
}

function encodeApiReviewId(id: string): string {
  // A raw colon distinguishes dot segments from IDs encoded with encodeURIComponent.
  return id === "." || id === ".." ? `:${id}` : encodeURIComponent(id);
}

/** The origin of links that stay good after a restart: the signpost, or the daemon's own address without one. */
export function linkOrigin({ host, port, linkPort = port }: LocalDaemonInfo & { linkPort?: number }): string {
  return daemonOrigin({ host, port: linkPort });
}

function reviewLocator(info: LocalDaemonInfo, id: string) {
  const pageSegment = encodePageReviewId(id);
  const apiSegment = encodeApiReviewId(id);
  return {
    links: { url: `${linkOrigin(info)}/r/${pageSegment}`, apiUrl: `${daemonOrigin(info)}${collectionPath}/${apiSegment}` },
    encodedLength: Math.max(pageSegment.length, apiSegment.length),
  };
}

function decodeReviewId(segment: string): string {
  if (segment === ":." || segment === ":..") return segment.slice(1);
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalidRequest("Invalid review ID encoding");
  }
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

function requireField(body: Body, field: string): void {
  if (body[field] === undefined) throw invalidRequest(`${field} is required`);
}

function textList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidRequest(`${field} must be a list of text`);
  return value.map((entry) => text(entry, field));
}

/** The stored decisions' timestamp form: a malformed one is a bad request, not a changed decision. */
const decisionTimestamp = z.iso.datetime({ offset: true });

/** The decisions the owner confirmed, when the caller says which. Older callers send none and are not checked. */
function confirmedDecisions(value: unknown): ConfirmedDecision[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidRequest("confirmedDecisions must be a list of decisions");
  return value.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalidRequest("confirmedDecisions must be a list of decisions");
    }
    const { itemId, actionId, decidedAt } = entry as Body;
    if (!decisionTimestamp.safeParse(decidedAt).success) throw invalidRequest("decidedAt must be an ISO timestamp");
    return { itemId: text(itemId, "itemId"), actionId: text(actionId, "actionId"), decidedAt: decidedAt as string };
  });
}

function searchInteger(raw: string, field: string, minimum = 1): number {
  if (!/^\d+$/.test(raw)) throw invalidRequest(`Invalid ${field}`);
  return integer(Number(raw), field, minimum);
}

export async function readJson(request: Context["request"]): Promise<Body> {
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

function operation(route: Exclude<ReviewAction, "events" | "progress" | "replies" | "refresh" | "recheck" | "backup-status" | "submit" | "submit-confirmed">, body: Body): StoredDecisionOperation {
  switch (route) {
    case "decide":
    case "change":
      return {
        type: route, itemId: text(body.itemId, "itemId"), actionId: text(body.actionId, "actionId"),
        comment: body.comment === undefined ? undefined : text(body.comment, "comment"),
        decidedAt: new Date().toISOString(),
      };
    case "clear": return { type: route, itemId: text(body.itemId, "itemId") };
    case "accept-rest":
    case "accept-rest-confirmed": {
      if (route === "accept-rest-confirmed") requireField(body, "confirmedItemIds");
      const confirmedItemIds = textList(body.confirmedItemIds, "confirmedItemIds");
      return { type: "accept-rest", decidedAt: new Date().toISOString(), ...(confirmedItemIds && { confirmedItemIds }) };
    }
    case "reopen": return { type: route };
    case "read-report":
    case "acknowledge-report":
      return { type: route, itemId: text(body.itemId, "itemId"), at: new Date().toISOString() };
    case "unacknowledge-report":
      return { type: route, itemId: text(body.itemId, "itemId") };
    case "ask-decision":
      return {
        type: route, itemId: text(body.itemId, "itemId"), line: text(body.line, "line"), at: new Date().toISOString(),
        comment: body.comment === undefined ? undefined : text(body.comment, "comment"),
      };
    case "withdraw-decision-ask":
      return { type: route, itemId: text(body.itemId, "itemId"), line: text(body.line, "line") };
  }
}

function reviewError(reason: string, message = reason): DaemonHttpError {
  const code = reason.replaceAll("-", "_");
  switch (reason) {
    case "review-not-found":
    case "series-not-found":
    case "unknown-item": return new DaemonHttpError(404, code, message);
    case "renderer-missing":
    case "hard-links-unavailable": return new DaemonHttpError(500, code, message);
    case "invalid-revision":
    case "revision-conflict":
    case "review-submitted":
    case "review-open":
    case "already-decided":
    case "not-decided":
    case "series-instance-conflict":
    case "plan-changed":
    case "decisions-changed":
    case "no-decisions":
    case "stale-decision": return new DaemonHttpError(409, code, message);
    default: return new DaemonHttpError(400, code, message);
  }
}

const hostRouteNames = new Set<string>(hostRoutes.map((route) => route.name));

function isHostRoute(route: ApiRoute): route is HostRoute {
  return hostRouteNames.has(route);
}

export async function handleReviewRoute(
  route: ApiRoute, context: Context, store: ReviewStore, shutdown: AbortSignal, host: HostServices, exports: ExportServices,
) {
  if (isHostRoute(route)) return handleHostRoute(route, context, host);
  if (isAssetRoute(route)) return handleAssetRoute(route, context, store.home);
  try {
    await dispatch(route, context, store, shutdown, host, exports);
  } catch (error) {
    if (error instanceof ReviewStoreError && error.code === "asset_missing") {
      sendJson(context.response, 400, {
        schemaVersion: 1,
        error: { code: "asset_missing", message: error.message, paths: error.paths ?? [] },
      }, context.headers);
      return;
    }
    if (error instanceof ReviewStoreError || error instanceof ExportError) throw reviewError(error.code, error.message);
    throw error;
  }
}

/** The report a download asks for: by its ID or, when the ID is too long for an address, by its place in the revision. */
async function downloadReportId(store: ReviewStore, reviewId: string, revision: number | undefined, search: URLSearchParams): Promise<string | undefined> {
  const reportId = search.get("report") ?? undefined;
  const rawItem = search.get("item");
  if (rawItem === null) return reportId;
  if (reportId !== undefined) throw invalidRequest("Use report or item, not both");
  // Only a revision's items keep their places.
  if (revision === undefined) throw invalidRequest("item needs revision");
  const place = searchInteger(rawItem, "item", 0);
  const review = await store.getReview(reviewId, revision);
  if (!review) throw new ExportError("review-not-found", `There is no revision ${revision} of review "${reviewId}".`);
  const item = review.request.items[place];
  if (!item) throw new ExportError("unknown-item", `Review "${reviewId}" has no item at place ${place}.`);
  return item.id;
}

async function dispatch(
  route: Exclude<ApiRoute, HostRoute | AssetRoute>, { request, response, url, params, headers, info }: Context, store: ReviewStore, shutdown: AbortSignal,
  host: HostServices, exports: ExportServices,
) {
  if (route === "list") {
    const state = url.searchParams.get("state");
    if (state !== null && state !== "open" && state !== "submitted") throw invalidRequest("Invalid review state");
    const archived = url.searchParams.get("includeArchived");
    if (archived !== null && archived !== "true" && archived !== "false") throw invalidRequest("includeArchived must be true or false");
    const reviews = await store.listReviews(state ?? undefined, { includeArchived: archived === "true" });
    return sendJson(response, 200, reviews.map((review) => ({
      ...review, ...reviewLocator(info, review.reviewId).links,
    })), headers);
  }
  if (route === "publish") {
    const body = await readJson(request);
    const id = text(body.reviewId, "reviewId");
    const { links, encodedLength } = reviewLocator(info, id);
    if (encodedLength > MAX_ENCODED_REVIEW_ID_BYTES) {
      throw invalidRequest("Encoded review ID exceeds the URL length limit");
    }
    const publication = await store.publish(body);
    return sendJson(response, 200, { ...publication, ...links }, headers);
  }
  if (route === "series") return sendJson(response, 200, await store.listSeries(decodeReviewId(params.seriesId!)), headers);
  if (route === "archive-series" || route === "unarchive-series") {
    const seriesId = decodeReviewId(params.seriesId!);
    const { reviewIds } = await (route === "archive-series" ? store.archiveSeries(seriesId) : store.unarchiveSeries(seriesId));
    return sendJson(response, 200, { seriesId, reviewIds }, headers);
  }
  const reviewId = decodeReviewId(params.reviewId!);
  // Archiving hides a review from the default list and changes nothing else. Repeating either call changes nothing.
  if (route === "archive-review" || route === "unarchive-review") {
    await (route === "archive-review" ? store.archiveReview(reviewId) : store.unarchiveReview(reviewId));
    return sendEmpty(response, 204, headers);
  }
  if (route === "download-export") {
    const format = url.searchParams.get("format");
    if (format !== "html" && format !== "json" && format !== "form") throw invalidRequest("format must be html, json or form");
    const rawRevision = url.searchParams.get("revision");
    const asked = rawRevision === null ? undefined : searchInteger(rawRevision, "revision");
    const pairId = url.searchParams.get("pair");
    if (pairId !== null && !/^[A-Za-z0-9-]{1,64}$/.test(pairId)) throw invalidRequest("pair must be 1 to 64 letters, digits or hyphens");
    const attemptId = url.searchParams.get("attempt");
    const downloading = format === "form" && url.searchParams.get("download") === "1";
    if (attemptId !== null) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(attemptId)) throw invalidRequest("attempt must be 1 to 64 letters, digits or hyphens");
      if (pairId === null || (format !== "html" && !downloading)) throw invalidRequest("attempt requires a paired page or its download form");
    }
    const reportId = await downloadReportId(store, reviewId, asked, url.searchParams);
    // A pair belongs to one revision, so "the latest" is settled before the pair is looked up.
    const revision = pairId === null ? asked : asked ?? (await store.getReview(reviewId))?.request.revision;
    const wanted = { reviewId, reportId, revision };
    const { downloadPairs, pairScreenshots, attemptScreenshots } = storeQueues(store);
    const pair = pairId === null || revision === undefined ? undefined : { id: pairId, wanted: { ...wanted, revision } };
    // Complete image reads can be shared with the first download. A preview with missing images must be read again.
    const build = () => buildExport(store, exports.renderer, wanted, exports.now, exports.screenshots, pair
      ? (read, retryIncomplete, signal) =>
        pairScreenshots.get(pair.id, pair.wanted, exports.now, read, ({ incomplete }) => !incomplete, retryIncomplete, signal)
      : undefined);
    // Keep the sheet pair while using it and track each download response's interest in the image read.
    if (response.destroyed) return;
    const connection = new AbortController();
    const onClose = () => connection.abort();
    response.once("close", onClose);
    const rendered = async <T>(render: (download: Pick<BuiltExport, "page" | "form">) => Promise<T>) => {
      // The sheet can close while the download is still waiting for review metadata.
      if (pair) pairScreenshots.retainRunning(pair.id, pair.wanted, connection.signal);
      const use = (built: BuiltExport) => render(pair
        ? built.downloadAttempt((read) => attemptScreenshots.get(
          attemptId === null ? pair.id : `${pair.id}:${attemptId}`, pair.wanted, exports.now, read,
          // A click retains its answer for a late counterpart. Without a click ID, only overlapping requests share this entry.
          () => attemptId !== null, false, connection.signal,
        ))
        : { page: () => built.page(true, connection.signal), form: () => built.form(true, connection.signal) });
      return pair ? downloadPairs.use(pair.id, pair.wanted, exports.now, build, use) : use(await build());
    };
    try {
      if (format === "form") {
        const form = downloading
          ? await rendered((download) => download.form())
          : await (await build()).form(false, connection.signal);
        if (!connection.signal.aborted) sendJson(response, 200, form, headers);
        return;
      }
      const file = format === "html"
        ? await rendered((download) => download.page())
        : await (pair ? downloadPairs.get(pair.id, pair.wanted, exports.now, build) : build())
          .then((built) => ({ data: built.json, name: built.files.json, form: undefined }));
      if (connection.signal.aborted) return;
      const data = Buffer.from(file.data);
      const pageType = file.form === "bundle" ? "application/zip" : "text/html; charset=utf-8";
      response.writeHead(200, {
        ...headers,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-type": format === "html" ? pageType : "application/json; charset=utf-8",
        "content-length": data.byteLength,
        // A download is data, never a page that runs in the daemon's origin.
        "content-security-policy": "default-src 'none'; sandbox",
        "content-disposition": `attachment; filename="${file.name}"`,
      });
      response.end(data);
    } catch (error) {
      if (!connection.signal.aborted) throw error;
    } finally {
      response.off("close", onClose);
      connection.abort();
    }
    return;
  }
  if (route === "write-export") {
    const body = await readJson(request);
    const { revision, directory, files, paths, form, screenshots, imageBytes, missingAllScreenshots } = (await exportAndNotify(store, exports, {
      reviewId, reportId: body.reportId == null ? undefined : text(body.reportId, "reportId"),
      revision: body.revision === undefined ? undefined : integer(body.revision, "revision"),
    }, { serializePublish: (task) => serializedExport(store, reviewId, task) }))!;
    return sendJson(response, 200, {
      revision, directory, files, paths, ...(screenshots || missingAllScreenshots ? { form, screenshots, imageBytes } : {}),
    }, headers);
  }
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
    case "backup-status": {
      const step = text(body.step, "step");
      const note = body.note == null ? undefined : text(body.note, "note");
      const backupUrl = body.url == null ? undefined : text(body.url, "url");
      const exportSequence = body.exportSequence == null ? undefined : integer(body.exportSequence, "exportSequence");
      const status = await store.recordBackupStatus(reviewId, revision, step as BackupStep, { note, url: backupUrl, exportSequence });
      return sendJson(response, 200, { reviewId, ...status }, headers);
    }
    case "get":
    case "events":
      throw notFound();
    case "recheck": return serialized(store, reviewId, async () => {
      const { freshness, items } = await recheck(store, host, reviewId, revision, shutdown, true);
      const result = await store.applyDecision(reviewId, revision, { type: "recheck", freshness });
      if (!result.ok) throw reviewError(result.reason);
      return sendJson(response, 200, { decisions: result.decisions, basisCheck: { items } }, headers);
    });
    case "submit":
    case "submit-confirmed": {
      if (route === "submit-confirmed") requireField(body, "confirmedDecisions");
      const committed = await serialized(store, reviewId, async () => {
        const seen = body.seenStale;
        if (seen !== undefined && (!Array.isArray(seen) || seen.some((id) => typeof id !== "string"))) {
          throw invalidRequest("Expected seenStale to be a list of item IDs");
        }
        const confirmed = confirmedDecisions(body.confirmedDecisions);
        // Older callers submit directly. The web sheet confirms every stale item before closing the review.
        const checking = recheck(store, host, reviewId, revision, shutdown);
        const checked = await (seen === undefined ? checking.catch(() => null) : checking);
        const seenIds = new Set(seen);
        const unseenStale = seen !== undefined && checked?.stale.some((id) => !seenIds.has(id));
        // The decisions the owner confirmed must still hold even if the check found more stale items.
        const result = await store.applyDecision(reviewId, revision, {
          ...(unseenStale ? { type: "recheck" } : { type: "submit", submittedAt: new Date().toISOString() }),
          ...(confirmed && { confirmedDecisions: confirmed }),
          ...(checked && { freshness: checked.freshness }),
        });
        if (!result.ok) throw reviewError(result.reason);
        return { checked, unseenStale, result };
      });
      if (!committed.unseenStale && committed.result.decisions.state === "submitted") {
        const { latestSubmitExports } = storeQueues(store);
        const submitKey = `${reviewId}\0${revision}`;
        const submitSequence = committed.result.cursor;
        const tracker = latestSubmitExports.get(submitKey) ?? { latest: 0, active: 0 };
        if (submitSequence > tracker.latest) tracker.latest = submitSequence;
        tracker.active += 1;
        latestSubmitExports.set(submitKey, tracker);
        try {
          await exportOnSubmit(store, exports, reviewId, revision, committed.result.decisions, {
            sourceSubmitSequence: submitSequence,
            serializePublish: (task) => serializedExport(store, reviewId, task),
            isSuperseded: () => tracker.latest > submitSequence,
          });
        } finally {
          tracker.active -= 1;
          if (tracker.active === 0 && latestSubmitExports.get(submitKey) === tracker) latestSubmitExports.delete(submitKey);
        }
      }
      // Return the committed Submit snapshot's cursor so a concurrent reopen cannot be masked by the later export_ready event.
      const answer = { ...committed.result.decisions, cursor: committed.result.cursor };
      return sendJson(response, 200, committed.checked
        ? { ...answer, basisCheck: { newlyStale: committed.checked.newlyStale, items: committed.checked.items } }
        : answer, headers);
    }
    default: {
      const result = await store.applyDecision(reviewId, revision, operation(route, body));
      if (!result.ok) throw reviewError(result.reason);
      switch (route) {
        case "decide":
        case "change":
        case "clear":
        case "accept-rest":
        case "accept-rest-confirmed":
        case "reopen":
          return sendJson(response, 200, { ...result.decisions, cursor: result.cursor }, headers);
        default:
          return sendJson(response, 200, result.decisions, headers);
      }
    }
  }
}

async function recheck(
  store: ReviewStore, host: HostServices, reviewId: string, revision: number, shutdown: AbortSignal, strict = false,
): Promise<{ freshness: { stale: string[]; current: string[] }; newlyStale: string[]; stale: string[]; items: ItemBasisCheck[] }> {
  const current = await store.getReview(reviewId);
  if (!current) throw notFound();
  // Only the latest revision takes decisions. Refuse others before any git work.
  if (current.request.revision !== revision) throw reviewError("invalid-revision");
  // Refuse before any git work when the operation will be refused anyway.
  if (current.decisions.state === "submitted") {
    if (strict) throw reviewError("review-submitted");
    return { freshness: { stale: [], current: [] }, newlyStale: [], stale: [], items: [] };
  }
  // A damaged settings file must not hide the check: every repository is then "no folder".
  const folderOf = await folderLookup(host).catch(() => () => null);
  const items = await checkBases(current.request, folderOf, host.linear ?? {}, shutdown);
  const freshness = freshnessOf(items);
  const before = new Set(current.decisions.stale);
  const newlyStale = freshness.stale.filter((id) => !before.has(id));
  const nowCurrent = new Set(freshness.current);
  const stale = [...current.decisions.stale.filter((id) => !nowCurrent.has(id)), ...newlyStale];
  return { freshness, newlyStale, stale, items };
}

interface StoreQueueState {
  readonly queues: Map<string, Promise<unknown>>;
  readonly exportQueues: Map<string, Promise<unknown>>;
  readonly latestSubmitExports: Map<string, { latest: number; active: number }>;
  readonly downloadPairs: DownloadPairs;
  /** The images of the exports that an open Export sheet asks for. */
  readonly pairScreenshots: DownloadPairs<ExportScreenshotRead>;
  /** Shares download reads and retains incomplete results for requests with the same click ID. */
  readonly attemptScreenshots: DownloadPairs<ExportScreenshotRead>;
}

const queuesByStore = new WeakMap<ReviewStore, StoreQueueState>();

function storeQueues(store: ReviewStore): StoreQueueState {
  let state = queuesByStore.get(store);
  if (!state) {
    state = {
      queues: new Map(), exportQueues: new Map(), latestSubmitExports: new Map(),
      downloadPairs: new DownloadPairs(), pairScreenshots: new DownloadPairs(),
      // A late attachment must be able to join a live preview. Only the image read itself needs time to close.
      attemptScreenshots: new DownloadPairs({ replaceAbandoned: true }),
    };
    queuesByStore.set(store, state);
  }
  return state;
}

function runQueued<T>(map: Map<string, Promise<unknown>>, key: string, task: () => Promise<T>): Promise<T> {
  const run = (map.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  map.set(key, tail);
  void tail.then(() => { if (map.get(key) === tail) map.delete(key); });
  return run;
}

/** One freshness check at a time per review, from the first fetch to the stored result. */
function serialized<T>(store: ReviewStore, reviewId: string, task: () => Promise<T>): Promise<T> {
  return runQueued(storeQueues(store).queues, reviewId, task);
}

/** Serializes export file publication per review so overlapping exports never interleave renames or publish out of order. */
function serializedExport<T>(store: ReviewStore, reviewId: string, task: () => Promise<T>): Promise<T> {
  return runQueued(storeQueues(store).exportQueues, reviewId, task);
}
