import type { ConfirmedDecision, ReportReceiptEvent, ReviewDecision, ReviewDecisions, ReviewRequest } from "diffpanel";
import type { ExportForm } from "../export/model";
import type { ReviewBasisCheck } from "../stale/model";

/** Who archived a review: the owner, or the auto-archive pass. */
export type ArchivedBy = "owner" | "auto";

/** One row of GET /api/reviews. */
export interface ReviewSummary {
  reviewId: string;
  revision: number;
  title: string;
  state: "open" | "submitted";
  createdAt: string;
  submittedAt: string | null;
  /** How many items ask for a decision. Absent from an older daemon. */
  decisionItems?: number;
  /** The series of the review's first report instance and that instance's date. Absent from an older daemon. */
  series?: { id: string; title: string };
  instanceDate?: string;
  /** Set while the review is archived. Only listed when the list asks for archived reviews. */
  archivedAt?: string;
  archivedBy?: ArchivedBy;
  url: string;
  apiUrl: string;
}

export interface ReviewProgress {
  itemId: string;
  status: "working" | "applied";
  note: string | null;
}

export interface ReviewReply {
  id: number;
  itemId: string;
  text: string;
  createdAt: string;
}

export type BackupStep = "uploading" | "uploaded" | "summary_written" | "failed";
export type BackupFailedStage = "upload" | "summary";

export interface BackupStatus {
  revision: number;
  step: BackupStep;
  note?: string;
  url?: string;
  failedStage?: BackupFailedStage;
  exportSequence?: number;
  updatedAt: string;
  sequence?: number;
}

export type ExportReadyScope = { kind: "review" } | { kind: "report"; itemId: string };

export interface ExportReadyPaths {
  html: string;
  json: string;
}

export interface LastExport {
  revision: number;
  scope: ExportReadyScope;
  paths: ExportReadyPaths;
  exportedAt: string;
  sequence: number;
  sourceSubmitSequence?: number | null;
  backup?: BackupStatus | null;
}

/** GET /api/reviews/<reviewId>. */
export interface StoredReview {
  request: ReviewRequest;
  decisions: ReviewDecisions;
  progress: ReviewProgress[];
  replies: ReviewReply[];
  /** Latest backup status recorded for this revision, or null before any backup step. Absent from an older daemon. */
  backup?: BackupStatus | null;
  /** Latest export recorded for this revision, or null before any export. Absent from an older daemon. */
  lastExport?: LastExport | null;
  /** Latest export recorded per scope (`review` and exported reports) for this revision. Absent from an older daemon. */
  exports?: LastExport[];
  /** The last event recorded for this review; the event stream resumes after it. */
  cursor: number;
}

/** One message of the review's event stream. */
export type ReviewEvent = {
  sequence: number;
  reviewId: string;
  revision: number;
  createdAt: string;
} & (
  | { kind: "decided" | "changed"; itemId: string; decision: ReviewDecision }
  | { kind: "cleared"; itemId: string }
  | { kind: "refresh_requested"; itemId: string | null }
  | { kind: "submitted" | "reopened"; itemId: null }
  | { kind: "export_ready"; itemId: string | null; scope: ExportReadyScope; paths: ExportReadyPaths }
  | { kind: "backup_status"; itemId: null; step: BackupStep; note?: string; url?: string }
  | ({ kind: "progress" } & ReviewProgress)
  | ({ kind: "reply" } & ReviewReply)
  | ReportReceiptEvent
);

/** One dated instance of a report series, in the review that holds it. */
export interface SeriesInstance {
  reviewId: string;
  itemId: string;
  title: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Set while the review holding this instance is archived. */
  archivedAt?: string;
  archivedBy?: ArchivedBy;
}

/** GET /api/series/<seriesId>: the library's instances of the series, newest first. */
export interface SeriesList {
  id: string;
  title: string | null;
  instances: SeriesInstance[];
}

export interface SeriesClient {
  getSeries(seriesId: string): Promise<SeriesList>;
}

export type StreamStatus = "connecting" | "live" | "offline";

/** Daemon answers that mean the review changed under the page, so the page loads it again. */
const CONFLICT_CODES = new Set([
  "invalid_revision", "revision_conflict", "review_submitted", "review_open", "already_decided", "not_decided", "stale_decision",
  "plan_changed", "decisions_changed", "no_decisions",
]);

export function isConflict(failure: unknown): boolean {
  return failure instanceof ApiError && failure.code !== null && CONFLICT_CODES.has(failure.code);
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiFailure(response: Response): Promise<ApiError> {
  let message = `Diffpanel answered ${response.status}`;
  let code: string | null = null;
  try {
    const body = await response.json() as { error?: { message?: unknown; code?: unknown } };
    if (typeof body.error?.message === "string") message = body.error.message;
    if (typeof body.error?.code === "string") code = body.error.code;
  } catch {
    // Keep the status message when the body is not JSON.
  }
  return new ApiError(response.status, message, code);
}


export interface ReviewClient {
  /** The reviews, newest first. Archived reviews are left out unless asked for. */
  listReviews(options?: { includeArchived?: boolean }): Promise<ReviewSummary[]>;
  /** The review (or a specific revision of it), or null when the daemon has no matching review. */
  getReview(reviewId: string, revision?: number): Promise<StoredReview | null>;
  /** Streams the review's events after `cursor`. Returns a function that closes the stream. */
  watch(reviewId: string, cursor: number, handlers: {
    onevent: (event: ReviewEvent) => void;
    onstatus: (status: StreamStatus) => void;
  }): () => void;
}

/** One owner decision on an item, sent to the daemon against the revision the owner saw. */
export type DecisionChange =
  | { type: "decide" | "change"; itemId: string; actionId: string; comment?: string }
  | { type: "clear"; itemId: string };

/** A change to the whole review: decide the rest as recommended, submit, or reopen after a submit. */
export type ReviewChange =
  | { type: "accept-rest"; confirmedItemIds?: string[] }
  | { type: "submit"; seenStale?: string[]; confirmedDecisions?: ConfirmedDecision[] }
  | { type: "reopen" };

/** The decisions plus response metadata the Shell removes before the document is shown or stored. */
export type DecisionAnswer = ReviewDecisions & { basisCheck?: ReviewBasisCheck; cursor?: number };

export interface DecisionClient {
  /** Records the change and returns the review's decisions after it. */
  applyDecision(reviewId: string, revision: number, change: DecisionChange | ReviewChange): Promise<DecisionAnswer>;
}

export interface StaleClient {
  recheck(reviewId: string, revision: number): Promise<{ decisions: ReviewDecisions; basisCheck: ReviewBasisCheck }>;
  requestRefresh(reviewId: string, revision: number, itemId: string): Promise<void>;
}

export type ReportChange = { itemId: string } & (
  | { type: "read-report" | "acknowledge-report" | "unacknowledge-report" }
  | { type: "ask-decision" | "withdraw-decision-ask"; line: string }
);

export interface ReportClient {
  applyReportChange(reviewId: string, revision: number, change: ReportChange): Promise<ReviewDecisions>;
}

export type { ExportForm };

export interface ExportFormPreview extends ExportForm {
  /** Images or masks were missing at preview time and will be checked again for the download. */
  incomplete?: boolean;
}

/** What the daemon answers when it writes an export: where, under which names, and the form of one that shows screenshots. */
export interface ExportWritten extends Partial<ExportForm> {
  revision: number;
  /** The folder the two files are in. */
  directory: string;
  files: { html: string; json: string };
  paths: { html: string; json: string };
}

export interface ExportClient {
  /** Writes the review's HTML and JSON export, or one report's, to the exports folder of the Diffpanel data directory. */
  writeExport(reviewId: string, revision: number, reportId?: string): Promise<ExportWritten>;
  /** The form of the export at an address from `exportUrl` with the format "form". */
  exportForm?(url: string, signal: AbortSignal): Promise<ExportFormPreview>;
  /** Saves the file at an address from `exportUrl`. Without it the browser follows the link itself. */
  downloadExport?(url: string): Promise<void>;
}

/** The daemon's API path segment for a review ID: a raw colon marks the two dot-segment IDs. */
export function apiReviewSegment(reviewId: string): string {
  return reviewId === "." || reviewId === ".." ? `:${reviewId}` : encodeURIComponent(reviewId);
}

/** The longest encoded report ID a download address carries: Node limits the size of a request's headers. */
const MAX_ENCODED_REPORT_ID = 2048;

/**
 * The address a browser downloads an export file from: the review at this revision, or one of its reports.
 * `item` is the report's place in the revision, used in place of an ID that is too long. Files with the same `pair`
 * come from one export.
 */
export function exportUrl(
  reviewId: string, revision: number, format: "html" | "json" | "form", reportId?: string,
  { item, pair, attempt, download }: { item?: number; pair?: string; attempt?: string; download?: boolean } = {},
): string {
  const query = new URLSearchParams({ format, revision: String(revision) });
  if (reportId !== undefined) {
    const encodedLength = new URLSearchParams({ report: reportId }).toString().length - "report=".length;
    if (item !== undefined && encodedLength > MAX_ENCODED_REPORT_ID) query.set("item", String(item));
    else query.set("report", reportId);
  }
  if (pair !== undefined) query.set("pair", pair);
  if (attempt !== undefined) query.set("attempt", attempt);
  if (download) query.set("download", "1");
  return `/api/reviews/${apiReviewSegment(reviewId)}/export?${query}`;
}

export interface ArchiveClient {
  archiveReview(reviewId: string): Promise<void>;
  unarchiveReview(reviewId: string): Promise<void>;
  /** Archives or restores every run of a series; answers the reviews it covers. */
  archiveSeries(seriesId: string): Promise<{ reviewIds: string[] }>;
  unarchiveSeries(seriesId: string): Promise<{ reviewIds: string[] }>;
}

type EventSourceFactory = (url: string) => EventSource;

export function createReviewClient(
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  openEvents: EventSourceFactory = (url) => new EventSource(url),
): ReviewClient & DecisionClient & ReportClient & StaleClient & ExportClient & SeriesClient & ArchiveClient {
  function get(path: string): Promise<Response> {
    return fetcher(path, { headers: { accept: "application/json" }, cache: "no-store" });
  }

  async function readJson<T>(response: Response): Promise<T> {
    if (!response.ok) throw await apiFailure(response);
    return await response.json() as T;
  }

  async function post(path: string, body: object): Promise<Response> {
    const response = await fetcher(path, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    if (!response.ok) throw await apiFailure(response);
    return response;
  }

  function postReview(reviewId: string, action: string, body: object): Promise<Response> {
    return post(`/api/reviews/${apiReviewSegment(reviewId)}/${action}`, body);
  }

  async function postSeries(seriesId: string, action: string): Promise<{ reviewIds: string[] }> {
    const { reviewIds } = await (await post(`/api/series/${apiReviewSegment(seriesId)}/${action}`, {})).json() as { reviewIds: string[] };
    return { reviewIds };
  }

  return {
    async listReviews({ includeArchived = false } = {}) {
      return readJson<ReviewSummary[]>(await get(includeArchived ? "/api/reviews?includeArchived=true" : "/api/reviews"));
    },
    async getReview(reviewId, revision) {
      const query = revision === undefined ? "" : `?revision=${revision}`;
      const response = await get(`/api/reviews/${apiReviewSegment(reviewId)}${query}`);
      return response.status === 404 ? null : readJson<StoredReview>(response);
    },
    async getSeries(seriesId) {
      return readJson<SeriesList>(await get(`/api/series/${apiReviewSegment(seriesId)}`));
    },
    watch(reviewId, cursor, { onevent, onstatus }) {
      const source = openEvents(`/api/reviews/${apiReviewSegment(reviewId)}/events?cursor=${cursor}`);
      onstatus("connecting");
      source.onopen = () => onstatus("live");
      // EventSource reconnects by itself with Last-Event-ID unless the daemon refused the stream.
      source.onerror = () => onstatus(source.readyState === 2 ? "offline" : "connecting");
      source.onmessage = (message: MessageEvent<string>) => {
        let event: ReviewEvent;
        try {
          event = JSON.parse(message.data) as ReviewEvent;
        } catch {
          return;
        }
        if (event && typeof event === "object" && event.reviewId === reviewId) onevent(event);
      };
      return () => source.close();
    },
    async applyDecision(reviewId, revision, change) {
      const { type, ...fields } = change;
      // An older daemon ignores confirmation fields and would save anyway. It does not know the confirmed addresses,
      // so it refuses them; never retry a refused one at the plain address.
      const confirmed = (change.type === "accept-rest" && change.confirmedItemIds !== undefined)
        || (change.type === "submit" && change.confirmedDecisions !== undefined);
      const action = confirmed ? `${type}-confirmed` : type;
      const answer = await (await postReview(reviewId, action, { revision, ...fields })).json() as DecisionAnswer;
      if (change.type !== "submit" || change.seenStale === undefined) delete answer.basisCheck;
      return answer;
    },
    async applyReportChange(reviewId, revision, { type, ...fields }) {
      return await (await postReview(reviewId, type, { revision, ...fields })).json() as ReviewDecisions;
    },
    async recheck(reviewId, revision) {
      return await (await postReview(reviewId, "recheck", { revision })).json() as Awaited<ReturnType<StaleClient["recheck"]>>;
    },
    async writeExport(reviewId, revision, reportId) {
      return await (await postReview(reviewId, "export", { revision, ...(reportId === undefined ? {} : { reportId }) })).json() as ExportWritten;
    },
    async exportForm(url, signal) {
      return readJson<ExportFormPreview>(await fetcher(url, { headers: { accept: "application/json" }, cache: "no-store", signal }));
    },
    async requestRefresh(reviewId, revision, itemId) {
      await postReview(reviewId, "refresh", { revision, itemId });
    },
    async archiveReview(reviewId) {
      await postReview(reviewId, "archive", {});
    },
    async unarchiveReview(reviewId) {
      await postReview(reviewId, "unarchive", {});
    },
    archiveSeries: (seriesId) => postSeries(seriesId, "archive"),
    unarchiveSeries: (seriesId) => postSeries(seriesId, "unarchive"),
  };
}
