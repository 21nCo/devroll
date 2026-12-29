/// <reference lib="es2024.string" />

import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Adapter, TransactionAdapter, WhereClause } from "@superfunctions/db";
import Database from "better-sqlite3";
import type { Kysely } from "kysely";
import {
  canonicalReviewJson, createReviewDecisions, hashReviewSnapshot, httpUrl, reduceReviewDecisions,
  reportReceiptsForRequest, isDecisionItem, validateReviewRequest, type ReportReceiptEvent,
  type ReviewDecision, type ReviewDecisionOperation, type ReviewDecisionResult,
  type ReviewDecisions, type ReviewRequest,
} from "diffpanel";
import { assertDiffpanelStorageOwner, defaultDiffpanelHome } from "../paths.js";
import { findMissingAssetPaths, screenshotRefsInRequest } from "../missing-assets.js";
import { initializeReviewSchema, reviewJsonSchema, reviewTables } from "./schema.js";

export type StoredDecisionOperation = Exclude<ReviewDecisionOperation, { type: "carry-over" }>;
export type StoredDecisionResult =
  | (Extract<ReviewDecisionResult, { ok: true }> & {
      /** The last event for this review in the transaction that saved the decisions. */
      cursor: number;
    })
  | Extract<ReviewDecisionResult, { ok: false }>;
export type ReviewProgressStatus = "working" | "applied";
export const BACKUP_STEPS = ["uploading", "uploaded", "summary_written", "failed"] as const;
export type BackupStep = (typeof BACKUP_STEPS)[number];
export type ExportReadyScope = { kind: "review" } | { kind: "report"; itemId: string };
export interface ExportReadyPaths {
  html: string;
  json: string;
}
export interface ExportReadyOptions {
  sourceSubmitSequence?: number;
  /** Unique source screenshots in the saved export, excluding change masks. */
  screenshots?: number;
}
export type BackupFailedStage = "upload" | "summary";
export interface ReviewBackupStatus {
  revision: number;
  step: BackupStep;
  note?: string;
  url?: string;
  /** The stage that failed when `step === "failed"`, derived from the current attempt's last completed step. */
  failedStage?: BackupFailedStage;
  /** Sequence of the originating `export_ready` event, when supplied by the agent. */
  exportSequence?: number;
  updatedAt: string;
  /** Sequence of the event that recorded this status. */
  sequence: number;
}
export interface ReviewLastExport {
  revision: number;
  scope: ExportReadyScope;
  paths: ExportReadyPaths;
  exportedAt: string;
  sequence: number;
  /** Sequence of the `submitted` event that triggered this automatic export, or null for manual exports. */
  sourceSubmitSequence?: number | null;
  /** Unique source screenshots in the saved export, absent for older events. */
  screenshots?: number;
  /** Latest backup status explicitly bound to this export via `exportSequence`, when present. */
  backup?: ReviewBackupStatus | null;
}
export type ArchivedBy = "owner" | "auto";
/** The ages, in days, that the auto-archive setting offers besides never. */
export const AUTO_ARCHIVE_DAYS = [14, 30, 90] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS)[number];
const DAY_MS = 86_400_000;

export interface ReviewProgress {
  itemId: string;
  status: ReviewProgressStatus;
  note: string | null;
}

export interface ReviewReply {
  id: number;
  itemId: string;
  text: string;
  createdAt: string;
}

type ReviewEventDetail =
  | { kind: "decided" | "changed"; itemId: string; decision: ReviewDecision }
  | { kind: "cleared"; itemId: string }
  | { kind: "refresh_requested"; itemId: string | null }
  | { kind: "submitted" | "reopened"; itemId: null }
  | { kind: "export_ready"; itemId: string | null; scope: ExportReadyScope; paths: ExportReadyPaths; sourceSubmitSequence?: number | null; screenshots?: number }
  | { kind: "backup_status"; itemId: null; step: BackupStep; note?: string; url?: string; exportSequence?: number }
  | ReportReceiptEvent
  | ({ kind: "progress" } & ReviewProgress)
  | ({ kind: "reply" } & ReviewReply);

export type ReviewEvent = ReviewEventDetail & {
  sequence: number;
  reviewId: string;
  revision: number;
  createdAt: string;
};

export interface ReviewPublication {
  reviewId: string;
  revision: number;
  snapshot: string;
}

export interface StoredDecisionReview {
  request: ReviewRequest;
  decisions: ReviewDecisions;
  progress: ReviewProgress[];
  replies: ReviewReply[];
  /** Latest backup status recorded for this revision, or null before any backup step. */
  backup: ReviewBackupStatus | null;
  /** Latest export recorded for this revision, or null before any export. */
  lastExport: ReviewLastExport | null;
  /** Latest export recorded for each scope (`review` and exported reports) of this revision. */
  exports: ReviewLastExport[];
  /** The last event observed for this review, or zero before its first event. */
  cursor: number;
}

export interface StoredReviewSummary {
  reviewId: string;
  revision: number;
  title: string;
  state: ReviewDecisions["state"];
  createdAt: string;
  submittedAt: string | null;
  /** How many items of the current revision ask for a decision; a review with none is read, not decided. */
  decisionItems: number;
  /** The series of the review's first report instance (by item ID), with that instance's date. Absent when it holds none. */
  series?: { id: string; title: string };
  instanceDate?: string;
  /** Set while the review is archived. An archived review is hidden from the default list and otherwise unchanged. */
  archivedAt?: string;
  archivedBy?: ArchivedBy;
}

/** One dated instance of a report series, in the review that holds it. */
export interface SeriesInstance {
  reviewId: string;
  itemId: string;
  /** The report item's title. */
  title: string;
  /** The instance date, YYYY-MM-DD. */
  date: string;
  /** Set while the review that holds the instance is archived. */
  archivedAt?: string;
  archivedBy?: ArchivedBy;
}

export interface SeriesInstances {
  id: string;
  /** The title the newest instance gives the series, or null when the library holds no instance of it. */
  title: string | null;
  /** Newest first. Archived instances are listed, marked as archived. */
  instances: SeriesInstance[];
  /** Set while the series is archived as a whole: every run it holds was archived with it, or before. */
  archivedAt?: string;
  archivedBy?: ArchivedBy;
}

export interface ListReviewsOptions {
  /** Include archived reviews. Default false. */
  includeArchived?: boolean;
}

export interface AutoArchiveOptions {
  /** Archive items that were done at least this many days ago; null is Never. Default 30. */
  olderThanDays?: AutoArchiveDays | null;
  /** The clock of the pass. */
  now?: Date;
}

export interface AutoArchiveResult {
  /** The reviews this pass moved, by review ID. A review that another pass moved first is not listed. */
  archivedReviewIds: string[];
}

type ReviewStoreErrorCode = "invalid-input" | "review-not-found" | "invalid-revision" | "revision-conflict" |
  "review-submitted" | "unknown-item" | "stale-decision" | "series-instance-conflict" | "series-not-found" |
  "asset_missing";

export interface ReviewStoreErrorDetails {
  readonly paths?: readonly string[];
}

export class ReviewStoreError extends Error {
  readonly paths?: readonly string[];

  constructor(readonly code: ReviewStoreErrorCode, message: string = code, details?: ReviewStoreErrorDetails) {
    super(message);
    this.name = "ReviewStoreError";
    if (details?.paths) this.paths = details.paths;
  }
}

interface ReviewRow {
  review_id: string;
  revision: number;
  title: string;
  state: ReviewDecisions["state"];
  created_at: string;
  submitted_at: string | null;
  /** The decision items of the current revision; filled in by the schema migration for older libraries. */
  decision_items: number | null;
  /** The revision the count was written for. */
  decision_items_revision: number | null;
  archived_at: string | null;
  archived_by: ArchivedBy | null;
  /** When the owner last restored the review; the auto pass counts the age of a restored review from then. */
  restored_at: string | null;
}

interface SeriesArchiveRow {
  series_id: string;
  archived_at: string;
  archived_by: ArchivedBy;
}

interface SeriesRow {
  series_id: string;
  instance_date: string;
  series_title: string;
  review_id: string;
  /** The review revision the row was written for. */
  revision: number;
  item_id: string;
  item_title: string;
}

interface RevisionRow {
  request_json: string;
  snapshot: string;
}

interface ProgressRow {
  item_id: string;
  status: ReviewProgressStatus;
  note: string | null;
}

interface ReplyRow {
  id: number;
  item_id: string;
  text: string;
  created_at: string;
}

interface EventRow {
  sequence: number;
  review_id: string;
  revision: number;
  detail_json: ReviewEventDetail;
  created_at: string;
}

const decisionOperations = new Set<StoredDecisionOperation["type"]>([
  "decide", "change", "clear", "accept-rest", "submit", "reopen", "recheck",
  "read-report", "acknowledge-report", "unacknowledge-report", "ask-decision", "withdraw-decision-ask",
]);
const backupSteps = new Set<string>(BACKUP_STEPS);
const newestEvent = [{ field: "sequence", direction: "desc" }] as const;

function eq(field: string, value: string | number | null): WhereClause {
  return { field, operator: "eq", value };
}

function revisionWhere(reviewId: string, revision: number): WhereClause[] {
  return [eq("review_id", reviewId), eq("revision", revision)];
}

function requireWellFormedText(value: string, field: string): void {
  if (typeof value !== "string" || !value.isWellFormed()) {
    throw new ReviewStoreError("invalid-input", `${field} must be well-formed Unicode text`);
  }
}

function validateBackupUrl(value: string): string {
  requireWellFormedText(value, "Backup URL");
  const parsed = httpUrl.safeParse(value);
  if (!parsed.success) {
    throw new ReviewStoreError("invalid-input", parsed.error.issues[0]?.message ?? "Backup URL must be a valid http or https URL");
  }
  return value;
}

function reduceBackupStatuses(revision: number, rows: readonly EventRow[]): {
  latest: ReviewBackupStatus | null;
  byExport: Map<number, ReviewBackupStatus>;
} {
  let latest: ReviewBackupStatus | null = null;
  let currentKey: number | "default" = "default";
  const attempts = new Map<number | "default", { url?: string; uploadedInAttempt: boolean }>();
  const byExport = new Map<number, ReviewBackupStatus>();
  for (const row of rows) {
    if (row.detail_json.kind !== "backup_status") continue;
    const { step, note, url, exportSequence } = row.detail_json;
    // Tagged steps stay isolated in their export slot; untagged follow-up steps continue the active uploading attempt.
    const key: number | "default" =
      exportSequence !== undefined ? exportSequence : (step === "uploading" ? "default" : currentKey);
    if (step === "uploading") currentKey = key;
    const effectiveExportSequence = key === "default" ? undefined : key;
    let state = attempts.get(key);
    // Starting a fresh upload resets URL and stage progress for this export attempt only.
    if (!state || step === "uploading") {
      state = { url, uploadedInAttempt: false };
      attempts.set(key, state);
    } else {
      if (url !== undefined) state.url = url;
    }
    if (step === "uploaded" || step === "summary_written") state.uploadedInAttempt = true;
    const status: ReviewBackupStatus = {
      revision,
      step,
      ...(note !== undefined ? { note } : {}),
      ...(state.url !== undefined ? { url: state.url } : {}),
      ...(step === "failed" ? { failedStage: state.uploadedInAttempt ? "summary" : "upload" } : {}),
      ...(effectiveExportSequence !== undefined ? { exportSequence: effectiveExportSequence } : {}),
      updatedAt: row.created_at,
      sequence: row.sequence,
    };
    latest = status;
    if (effectiveExportSequence !== undefined) byExport.set(effectiveExportSequence, status);
  }
  return { latest, byExport };
}

function latestBackupStatus(revision: number, rows: readonly EventRow[]): ReviewBackupStatus | null {
  return reduceBackupStatuses(revision, rows).latest;
}

function toLastExport(
  revision: number, row: EventRow, byExport?: ReadonlyMap<number, ReviewBackupStatus>,
): ReviewLastExport | null {
  if (row.detail_json.kind !== "export_ready") return null;
  const boundBackup = byExport?.get(row.sequence);
  return {
    revision,
    scope: row.detail_json.scope,
    paths: row.detail_json.paths,
    exportedAt: row.created_at,
    sequence: row.sequence,
    ...(row.detail_json.sourceSubmitSequence !== undefined ? { sourceSubmitSequence: row.detail_json.sourceSubmitSequence } : {}),
    ...(row.detail_json.screenshots !== undefined ? { screenshots: row.detail_json.screenshots } : {}),
    ...(boundBackup !== undefined ? { backup: boundBackup } : {}),
  };
}

function latestExportReady(
  revision: number, rows: readonly EventRow[], byExport?: ReadonlyMap<number, ReviewBackupStatus>,
): ReviewLastExport | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const entry = toLastExport(revision, rows[index]!, byExport);
    if (entry) return entry;
  }
  return null;
}

function latestExportsByScope(
  revision: number, rows: readonly EventRow[], byExport?: ReadonlyMap<number, ReviewBackupStatus>,
): ReviewLastExport[] {
  const byScope = new Map<string, ReviewLastExport>();
  for (const row of rows) {
    const entry = toLastExport(revision, row, byExport);
    if (!entry) continue;
    const key = entry.scope.kind === "review" ? "review" : `report:${entry.scope.itemId}`;
    byScope.set(key, entry);
  }
  return [...byScope.values()];
}

function toReply(row: ReplyRow): ReviewReply {
  return { id: row.id, itemId: row.item_id, text: row.text, createdAt: row.created_at };
}

function archiveOf(row: { archived_at: string | null; archived_by: ArchivedBy | null }) {
  return row.archived_at === null ? {} : { archivedAt: row.archived_at, archivedBy: row.archived_by ?? undefined };
}

function seriesOf(row: SeriesRow | undefined): Pick<StoredReviewSummary, "series" | "instanceDate"> {
  return row ? { series: { id: row.series_id, title: row.series_title }, instanceDate: row.instance_date } : {};
}

/**
 * The series ID rides in the URL of its list (`/api/series/<id>`). A series ID is a short stable name, so this keeps it
 * far inside the daemon's 8 KB budget for an encoded path segment: every series that publishes can be listed.
 */
const MAX_ENCODED_SERIES_ID = 1024;

/** The rows whose review is still at the revision they were written for; an older daemon's newer revision retires them. */
function currentSeriesRows(rows: SeriesRow[], reviews: ReadonlyMap<string, number>): SeriesRow[] {
  return rows.filter((row) => reviews.get(row.review_id) === row.revision);
}

/** Replaces the review's series instances with those of its new revision; another review's day is refused. */
async function indexSeries(tx: TransactionAdapter, request: ReviewRequest): Promise<void> {
  const { reviewId, revision } = request;
  await tx.delete({ model: "series", where: [eq("review_id", reviewId)] });
  for (const item of request.items) {
    if (item.type !== "report") continue;
    const { series, instanceDate } = item.report;
    if (!series) continue;
    // Checked for an undated report too: the report page still asks for its series by this ID.
    requireWellFormedText(series.id, "Series ID");
    requireWellFormedText(series.title, "Series title");
    if (encodeURIComponent(series.id).length > MAX_ENCODED_SERIES_ID) {
      throw new ReviewStoreError("invalid-input", `Series ID must encode to at most ${MAX_ENCODED_SERIES_ID} characters in a URL`);
    }
    if (instanceDate === undefined) continue;
    const day = [eq("series_id", series.id), eq("instance_date", instanceDate)];
    const held = await tx.findOne<SeriesRow>({ model: "series", where: day });
    if (held) {
      const holder = await tx.findOne<ReviewRow>({ model: "reviews", where: [eq("review_id", held.review_id)] });
      if (holder?.revision === held.revision) {
        throw new ReviewStoreError("series-instance-conflict", `Series ${series.id} already has an instance on ${instanceDate}`);
      }
      // The holder moved on without indexing (an older daemon): its row is stale.
      await tx.delete({ model: "series", where: day });
    }
    await tx.create({ model: "series", data: {
      series_id: series.id, instance_date: instanceDate, series_title: series.title,
      review_id: reviewId, revision, item_id: item.id, item_title: item.title,
    } });
  }
}

async function appendEvent(tx: TransactionAdapter, reviewId: string, revision: number, detail: ReviewEventDetail) {
  await tx.create({ model: "events", data: {
    review_id: reviewId, revision, kind: detail.kind, item_id: detail.itemId,
    detail_json: detail, created_at: detail.kind === "reply" ? detail.createdAt : new Date().toISOString(),
  } });
}

async function eventCursor(tx: TransactionAdapter, where: WhereClause[]): Promise<number> {
  const [latest] = await tx.findMany<{ sequence: number }>({
    model: "events", where, select: ["sequence"], orderBy: [...newestEvent], limit: 1,
  });
  return latest?.sequence ?? 0;
}

async function readRevision(tx: TransactionAdapter, reviewId: string, revision: number) {
  const where = revisionWhere(reviewId, revision);
  const revisionRow = await tx.findOne<RevisionRow>({ model: "revisions", where });
  if (!revisionRow) return null;
  const row = await tx.findOne<{ decisions_json: ReviewDecisions }>({ model: "decisions", where });
  if (!row) throw new Error(`Missing decisions for review ${reviewId} revision ${revision}`);
  const request = JSON.parse(revisionRow.request_json) as ReviewRequest;
  const decisions = row.decisions_json;
  // Revisions published before receipts were introduced can have reports and no receipt records.
  const reports = decisions.reports ?? reportReceiptsForRequest(request);
  return { request, decisions: reports.length ? { ...decisions, reports } : decisions };
}

function existingRevisionSync(database: Database.Database, reviewId: string, revision: number): ReviewRequest {
  requireWellFormedText(reviewId, "Review ID");
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new ReviewStoreError("invalid-input", "Revision must be a positive integer");
  }
  const review = database.prepare("SELECT 1 FROM reviews WHERE review_id = ?").get(reviewId);
  if (!review) throw new ReviewStoreError("review-not-found");
  const row = database.prepare("SELECT request_json FROM revisions WHERE review_id = ? AND revision = ?")
    .get(reviewId, revision) as { request_json: string } | undefined;
  if (!row) throw new ReviewStoreError("invalid-revision");
  return JSON.parse(row.request_json) as ReviewRequest;
}

function appendEventSync(database: Database.Database, reviewId: string, revision: number, detail: ReviewEventDetail): number {
  const createdAt = detail.kind === "reply" ? detail.createdAt : new Date().toISOString();
  const info = database.prepare(
    "INSERT INTO events (review_id, revision, kind, item_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(reviewId, revision, detail.kind, detail.itemId, JSON.stringify(detail), createdAt);
  return Number(info.lastInsertRowid);
}

async function currentRevision(tx: TransactionAdapter, reviewId: string, revision: number) {
  requireWellFormedText(reviewId, "Review ID");
  const review = await tx.findOne<ReviewRow>({ model: "reviews", where: [eq("review_id", reviewId)] });
  if (!review) throw new ReviewStoreError("review-not-found");
  if (review.revision !== revision) throw new ReviewStoreError("invalid-revision");
  return requireRevision(tx, reviewId, revision);
}

async function requireRevision(tx: TransactionAdapter, reviewId: string, revision: number) {
  const current = await readRevision(tx, reviewId, revision);
  if (!current) throw new Error(`Missing current revision for review ${reviewId}`);
  return current;
}

function requireItem(request: ReviewRequest, itemId: string): void {
  requireWellFormedText(itemId, "Item ID");
  if (!request.items.some((item) => item.id === itemId)) throw new ReviewStoreError("unknown-item");
}

function decisionEvents(
  before: ReviewDecisions, after: ReviewDecisions, operation: StoredDecisionOperation,
): ReviewEventDetail[] {
  switch (operation.type) {
    case "decide":
    case "change": {
      const decision = after.decisions.find(({ itemId }) => itemId === operation.itemId)!;
      return [{ kind: operation.type === "decide" ? "decided" : "changed", itemId: decision.itemId, decision }];
    }
    case "clear": return [{ kind: "cleared", itemId: operation.itemId }];
    case "accept-rest": {
      const open = new Set(before.open);
      return after.decisions.filter(({ itemId }) => open.has(itemId))
        .map((decision) => ({ kind: "decided", itemId: decision.itemId, decision }));
    }
    case "submit": return [{ kind: "submitted", itemId: null }];
    case "reopen": return [{ kind: "reopened", itemId: null }];
    default: return [];
  }
}

/**
 * A series is archived as a whole while every run it holds was archived no later than its record: a run restored, or
 * published or archived afterwards, ends it, so a stale record never brings back a series the owner did not archive.
 */
function archivedThrough(record: SeriesArchiveRow, runs: ReadonlyArray<Pick<ReviewRow, "archived_at">>): boolean {
  return runs.length > 0 && runs.every((run) => run.archived_at !== null && run.archived_at <= record.archived_at);
}

/** The reviews that hold a current instance of the series. */
async function seriesReviewIds(tx: TransactionAdapter, seriesId: string): Promise<string[]> {
  const held = await tx.findMany<SeriesRow>({ model: "series", where: [eq("series_id", seriesId)] });
  if (!held.length) return [];
  const reviews = await tx.findMany<ReviewRow>({
    model: "reviews", where: [{ field: "review_id", operator: "in", value: held.map((row) => row.review_id) }],
    select: ["review_id", "revision"],
  });
  return [...new Set(currentSeriesRows(held, new Map(reviews.map((review) => [review.review_id, review.revision])))
    .map((row) => row.review_id))].sort((a, b) => (a < b ? -1 : Number(a > b)));
}

/** Restores the archived reviews that match, and notes the restore so the auto pass does not take them straight back. */
function restoreReviews(tx: TransactionAdapter, where: WhereClause[]): Promise<number> {
  return tx.updateMany({
    model: "reviews", where: [...where, { field: "archived_at", operator: "ne", value: null }],
    data: { archived_at: null, archived_by: null, restored_at: new Date().toISOString() },
  });
}

/** Local review library. The daemon owns writes and drains pending operations before closing it. */
export class ReviewStore {
  private constructor(
    readonly home: string,
    readonly databasePath: string,
    private readonly db: Adapter,
    private readonly database: Database.Database,
    private readonly kysely: Kysely<unknown>,
  ) {}

  static async open(home = defaultDiffpanelHome()): Promise<ReviewStore> {
    home = assertDiffpanelStorageOwner(home);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const resolvedHome = await realpath(home);
    const databasePath = join(resolvedHome, "reviews.sqlite");
    const [{ kyselyAdapter }, { wrapWithSchema }, { Kysely, SqliteDialect }] = await Promise.all([
      import("@superfunctions/db/adapters"), import("@superfunctions/db/schema"), import("kysely"),
    ]);
    const database = new Database(databasePath);
    // Wait briefly for concurrent writers (for example `diffpanel export` writing while the daemon is active).
    database.pragma("busy_timeout = 5000");
    const kysely = new Kysely({ dialect: new SqliteDialect({ database }) });
    const db = wrapWithSchema(kyselyAdapter({ db: kysely, dialect: "sqlite", schema: reviewTables }), reviewJsonSchema);
    try {
      initializeReviewSchema(database);
      return new ReviewStore(resolvedHome, databasePath, db, database, kysely);
    } catch (error) {
      await db.close();
      // The adapter closes the handle only once it has used it.
      if (database.open) database.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    try {
      await this.db.close();
    } finally {
      if (this.database.open) this.database.close();
    }
  }

  async publish(input: unknown, staleItemIds?: readonly string[]): Promise<ReviewPublication> {
    const parsed = validateReviewRequest(input);
    if (!parsed.valid) throw new ReviewStoreError("invalid-input", parsed.errors.join("\n"));
    const { request } = parsed;
    const { reviewId, revision } = request;
    requireWellFormedText(reviewId, "Review ID");
    requireWellFormedText(request.title, "Review title");
    for (const item of request.items) requireWellFormedText(item.id, "Item ID");
    const snapshot = await hashReviewSnapshot(request);
    const receipt = { reviewId, revision, snapshot };
    // Runs inside the transaction once it is known to store this revision, so a retry of a stored revision gets its
    // receipt or conflict, a revision that is not newer or a submitted review gets its own error, and nothing is written first.
    const requireAssets = async () => {
      const missing = await findMissingAssetPaths(this.home, screenshotRefsInRequest(request));
      if (missing.length > 0) {
        throw new ReviewStoreError("asset_missing", `Missing library assets: ${missing.join(", ")}`, { paths: missing });
      }
    };
    return this.db.transaction(async (tx) => {
      const where = revisionWhere(reviewId, revision);
      const existing = await tx.findOne<RevisionRow>({ model: "revisions", where });
      if (existing) {
        if (existing.snapshot !== snapshot) throw new ReviewStoreError("revision-conflict");
        return receipt;
      }

      const reviewWhere = [eq("review_id", reviewId)];
      const review = await tx.findOne<ReviewRow>({ model: "reviews", where: reviewWhere });
      const latest = { revision, title: request.title, decision_items: request.items.filter(isDecisionItem).length, decision_items_revision: revision };
      let decisions: ReviewDecisions;
      let cleared: string[] = [];
      if (review) {
        const prior = await requireRevision(tx, reviewId, review.revision);
        const result = reduceReviewDecisions(prior.request, prior.decisions, {
          type: "carry-over", request, snapshot, staleItemIds,
        });
        if (!result.ok) {
          if (result.reason === "invalid-revision" || result.reason === "review-submitted") {
            throw new ReviewStoreError(result.reason);
          }
          throw new Error(`Could not carry over decisions: ${result.reason}`);
        }
        ({ decisions, clearedItemIds: cleared } = result);
        await requireAssets();
        // A new revision can ask for something new: it comes back to the list, and counts its age from now.
        const restored = review.archived_at === null ? {} : { archived_at: null, archived_by: null, restored_at: new Date().toISOString() };
        await tx.update({ model: "reviews", where: reviewWhere, data: { ...latest, ...restored } });
      } else {
        await requireAssets();
        decisions = createReviewDecisions(request, snapshot, staleItemIds);
        await tx.create({ model: "reviews", data: {
          review_id: reviewId, ...latest, state: decisions.state, created_at: request.createdAt,
        } });
      }

      const key = { review_id: reviewId, revision };
      await indexSeries(tx, request);
      await tx.create({ model: "revisions", data: { ...key, request_json: canonicalReviewJson(request), snapshot } });
      await tx.create({ model: "decisions", data: { ...key, decisions_json: decisions } });
      for (const itemId of cleared) await appendEvent(tx, reviewId, revision, { kind: "cleared", itemId });
      return receipt;
    });
  }

  async listReviews(state?: ReviewDecisions["state"], { includeArchived = false }: ListReviewsOptions = {}): Promise<StoredReviewSummary[]> {
    // One snapshot: a publish between the two reads must not pair a review with another revision's instance.
    const { rows, instances } = await this.db.transaction(async (tx) => {
      const reviews = await tx.findMany<ReviewRow>({
        model: "reviews", where: [...(state ? [eq("state", state)] : []), ...(includeArchived ? [] : [eq("archived_at", null)])],
        orderBy: [{ field: "review_id", direction: "asc" }],
      });
      const held = await tx.findMany<SeriesRow>({ model: "series", where: [], orderBy: [{ field: "item_id", direction: "desc" }] });
      const instances = new Map<string, SeriesRow>();
      for (const instance of currentSeriesRows(held, new Map(reviews.map((review) => [review.review_id, review.revision])))) {
        instances.set(instance.review_id, instance);
      }
      return { rows: reviews, instances };
    });
    return rows.map((row) => ({
      row,
      milliseconds: Date.parse(row.created_at),
      // Keep precision beyond milliseconds and treat equivalent fractional spellings as ties.
      fraction: (row.created_at.match(/\.(\d+)/)?.[1] ?? "").replace(/0+$/, ""),
    })).sort((a, b) => b.milliseconds - a.milliseconds || b.fraction.localeCompare(a.fraction))
      .map(({ row }) => ({
        reviewId: row.review_id, revision: row.revision, title: row.title, state: row.state,
        createdAt: row.created_at, submittedAt: row.submitted_at, decisionItems: row.decision_items ?? 0,
        ...seriesOf(instances.get(row.review_id)), ...archiveOf(row),
      }));
  }

  /** The instances of a report series that the library holds, newest first. */
  async listSeries(seriesId: string): Promise<SeriesInstances> {
    requireWellFormedText(seriesId, "Series ID");
    const { rows, reviews, archive } = await this.db.transaction(async (tx) => {
      const held = await tx.findMany<SeriesRow>({
        model: "series", where: [eq("series_id", seriesId)], orderBy: [{ field: "instance_date", direction: "desc" }],
      });
      // One read of every review's revision, not one lookup per edition: a daily series holds one review per day.
      const reviews = new Map<string, ReviewRow>();
      if (held.length) {
        for (const review of await tx.findMany<ReviewRow>({
          model: "reviews", where: [], select: ["review_id", "revision", "archived_at", "archived_by"],
        })) reviews.set(review.review_id, review);
      }
      const archive = await tx.findOne<SeriesArchiveRow>({ model: "seriesArchive", where: [eq("series_id", seriesId)] });
      return {
        rows: currentSeriesRows(held, new Map([...reviews].map(([id, { revision }]) => [id, revision]))), reviews, archive,
      };
    });
    return {
      id: seriesId,
      title: rows[0]?.series_title ?? null,
      instances: rows.map((row) => ({
        reviewId: row.review_id, itemId: row.item_id, title: row.item_title, date: row.instance_date,
        ...archiveOf(reviews.get(row.review_id)!),
      })),
      ...(archive && archivedThrough(archive, rows.map((row) => reviews.get(row.review_id)!))
        ? { archivedAt: archive.archived_at, archivedBy: archive.archived_by } : {}),
    };
  }

  /** Hides a review, a report or a report set from the default list. Nothing is deleted; archiving an archived review changes nothing. */
  async archiveReview(reviewId: string): Promise<void> {
    requireWellFormedText(reviewId, "Review ID");
    const changed = await this.db.updateMany({
      model: "reviews", where: [eq("review_id", reviewId), eq("archived_at", null)],
      data: { archived_at: new Date().toISOString(), archived_by: "owner" },
    });
    if (!changed) await this.requireReview(reviewId);
  }

  /** Brings an archived review back. A series it belongs to is no longer archived as a whole. */
  unarchiveReview(reviewId: string): Promise<void> {
    return this.db.transaction(async (tx) => {
      requireWellFormedText(reviewId, "Review ID");
      // The write comes first so the transaction holds the database's write lock before it reads.
      const changed = await restoreReviews(tx, [eq("review_id", reviewId)]);
      if (!changed && !(await tx.count({ model: "reviews", where: [eq("review_id", reviewId)] }))) {
        throw new ReviewStoreError("review-not-found");
      }
    });
  }

  /** Archives every run of a series and records the series as archived. All of it or none. */
  archiveSeries(seriesId: string): Promise<{ reviewIds: string[] }> {
    requireWellFormedText(seriesId, "Series ID");
    return this.db.transaction(async (tx) => {
      const where = [eq("series_id", seriesId)];
      // The write comes first so the transaction holds the database's write lock before it reads.
      await tx.updateMany({ model: "seriesArchive", where, data: { archived_by: "owner" } });
      const reviewIds = await seriesReviewIds(tx, seriesId);
      if (!reviewIds.length) throw new ReviewStoreError("series-not-found");
      const archivedAt = new Date().toISOString();
      // A series that is still archived through and through keeps the time it was archived; otherwise this archives it anew.
      const held = await tx.findOne<SeriesArchiveRow>({ model: "seriesArchive", where });
      const runs = await tx.findMany<ReviewRow>({
        model: "reviews", where: [{ field: "review_id", operator: "in", value: reviewIds }], select: ["review_id", "archived_at"],
      });
      if (!held || !archivedThrough(held, runs)) {
        await tx.delete({ model: "seriesArchive", where });
        await tx.create({ model: "seriesArchive", data: { series_id: seriesId, archived_at: archivedAt, archived_by: "owner" } });
      }
      await tx.updateMany({
        model: "reviews", where: [{ field: "review_id", operator: "in", value: reviewIds }, eq("archived_at", null)],
        data: { archived_at: archivedAt, archived_by: "owner" },
      });
      return { reviewIds };
    });
  }

  /** Brings every run of a series back and drops the series record. */
  unarchiveSeries(seriesId: string): Promise<{ reviewIds: string[] }> {
    requireWellFormedText(seriesId, "Series ID");
    return this.db.transaction(async (tx) => {
      // The write comes first so the transaction holds the database's write lock before it reads.
      await tx.delete({ model: "seriesArchive", where: [eq("series_id", seriesId)] });
      const reviewIds = await seriesReviewIds(tx, seriesId);
      if (!reviewIds.length) throw new ReviewStoreError("series-not-found");
      await restoreReviews(tx, [{ field: "review_id", operator: "in", value: reviewIds }]);
      return { reviewIds };
    });
  }

  /**
   * Archives what is done and older than the setting: submitted reviews, and reports and report sets that are all read.
   * Open reviews and unread reports never move. A review the owner restored counts its age from the restore.
   * Every review moves in its own single statement that holds only while the facts it was chosen on still hold, so a pass
   * that two processes run at once gives one result, and a pass that stops partway leaves whole reviews for the next to finish.
   */
  async autoArchive({ olderThanDays = 30, now = new Date() }: AutoArchiveOptions = {}): Promise<AutoArchiveResult> {
    if (olderThanDays !== null && !AUTO_ARCHIVE_DAYS.includes(olderThanDays)) {
      throw new ReviewStoreError("invalid-input", "Auto-archive age must be 14, 30 or 90 days, or null for never");
    }
    if (olderThanDays === null) return { archivedReviewIds: [] };
    const cutoff = now.getTime() - olderThanDays * DAY_MS;
    const archivedReviewIds: string[] = [];
    for (const row of await this.autoArchiveCandidates(cutoff)) {
      const changed = await this.db.updateMany({
        model: "reviews", where: [eq("review_id", row.review_id), eq("revision", row.revision), eq("archived_at", null),
          eq("restored_at", row.restored_at), eq("state", row.state), eq("submitted_at", row.submitted_at)],
        data: { archived_at: now.toISOString(), archived_by: "auto" },
      });
      if (changed) archivedReviewIds.push(row.review_id);
    }
    return { archivedReviewIds };
  }

  private autoArchiveCandidates(cutoff: number): Promise<ReviewRow[]> {
    return this.db.transaction(async (tx) => {
      const candidates: ReviewRow[] = [];
      const rows = await tx.findMany<ReviewRow>({
        model: "reviews", where: [eq("archived_at", null)], orderBy: [{ field: "review_id", direction: "asc" }],
      });
      for (const row of rows) {
        // Classified from the current request, never from the stored count: an older daemon can publish a revision without it.
        const stored = await readRevision(tx, row.review_id, row.revision);
        if (!stored) continue;
        const receipts = stored.decisions.reports ?? [];
        const decides = stored.request.items.some(isDecisionItem);
        // A review that asks for decisions is done once submitted; one that holds only reports, once there is one and all are read.
        if (decides ? row.state !== "submitted" || row.submitted_at === null : !receipts.length) continue;
        if (receipts.some((receipt) => receipt.readAt === undefined)) continue;
        const done = [decides ? row.submitted_at : null, row.restored_at, ...receipts.map((receipt) => receipt.readAt)]
          .filter((at): at is string => at != null).map((at) => Date.parse(at));
        if (done.every(Number.isFinite) && Math.max(...done) < cutoff) candidates.push(row);
      }
      return candidates;
    });
  }

  private async requireReview(reviewId: string): Promise<void> {
    if (!(await this.db.count({ model: "reviews", where: [eq("review_id", reviewId)] }))) {
      throw new ReviewStoreError("review-not-found");
    }
  }

  getReview(reviewId: string, revision?: number): Promise<StoredDecisionReview | null> {
    return this.db.transaction(async (tx) => {
      const reviewWhere = [eq("review_id", reviewId)];
      const selected = revision ?? (await tx.findOne<ReviewRow>({ model: "reviews", where: reviewWhere }))?.revision;
      if (selected === undefined) return null;
      const stored = await readRevision(tx, reviewId, selected);
      if (!stored) return null;
      const where = revisionWhere(reviewId, selected);
      const progress = await tx.findMany<ProgressRow>({ model: "progress", where, orderBy: [{ field: "item_id", direction: "asc" }] });
      const replies = await tx.findMany<ReplyRow>({ model: "replies", where, orderBy: [{ field: "id", direction: "asc" }] });
      const backupAndExportEvents = await tx.findMany<EventRow>({
        model: "events",
        where: [...where, { field: "kind", operator: "in", value: ["backup_status", "export_ready"] }],
        orderBy: [{ field: "sequence", direction: "asc" }],
      });
      const { latest: backup, byExport } = reduceBackupStatuses(selected, backupAndExportEvents);
      return {
        ...stored,
        progress: progress.map(({ item_id: itemId, status, note }) => ({ itemId, status, note })),
        replies: replies.map(toReply),
        backup,
        lastExport: latestExportReady(selected, backupAndExportEvents, byExport),
        exports: latestExportsByScope(selected, backupAndExportEvents, byExport),
        cursor: await eventCursor(tx, reviewWhere),
      };
    });
  }

  applyDecision(reviewId: string, revision: number, operation: StoredDecisionOperation): Promise<StoredDecisionResult> {
    return this.db.transaction(async (tx) => {
      if (!decisionOperations.has(operation.type)) throw new ReviewStoreError("invalid-input", "Unknown decision operation");
      if ("itemId" in operation) requireWellFormedText(operation.itemId, "Item ID");
      const current = await currentRevision(tx, reviewId, revision);
      const result = reduceReviewDecisions(current.request, current.decisions, operation);
      if (!result.ok) return result;

      const reviewWhere = [eq("review_id", reviewId)];
      const where = revisionWhere(reviewId, revision);
      await tx.update({ model: "decisions", where, data: { decisions_json: result.decisions } });
      if (result.decisions.state !== current.decisions.state) {
        await tx.update({ model: "reviews", where: reviewWhere, data: {
          state: result.decisions.state, submitted_at: result.decisions.submittedAt,
        } });
      }
      for (const detail of decisionEvents(current.decisions, result.decisions, operation)) {
        if (detail.kind === "changed" || detail.kind === "cleared") {
          await tx.delete({ model: "progress", where: [...where, eq("item_id", detail.itemId)] });
        }
        await appendEvent(tx, reviewId, revision, detail);
      }
      if (result.reportEvent) await appendEvent(tx, reviewId, revision, result.reportEvent);
      return { ...result, cursor: await eventCursor(tx, reviewWhere) };
    });
  }

  requestRefresh(reviewId: string, revision: number, itemId: string | null = null): Promise<void> {
    return this.db.transaction(async (tx) => {
      const { request, decisions } = await currentRevision(tx, reviewId, revision);
      if (decisions.state === "submitted") throw new ReviewStoreError("review-submitted");
      if (itemId !== null) requireItem(request, itemId);
      await appendEvent(tx, reviewId, revision, { kind: "refresh_requested", itemId });
    });
  }

  /** Use the cursor read alongside the agent's decision. Item changes invalidate older cursors. */
  setProgress(
    reviewId: string, revision: number, itemId: string, decisionCursor: number,
    status: ReviewProgressStatus, note: string | null = null,
  ): Promise<void> {
    return this.db.transaction(async (tx) => {
      if (!Number.isSafeInteger(decisionCursor) || decisionCursor < 0 ||
          (status !== "working" && status !== "applied")) {
        throw new ReviewStoreError("invalid-input", "Invalid progress");
      }
      if (note !== null) requireWellFormedText(note, "Progress note");
      const { request, decisions } = await currentRevision(tx, reviewId, revision);
      requireItem(request, itemId);
      const where = [...revisionWhere(reviewId, revision), eq("item_id", itemId)];
      const lastDecision = await eventCursor(tx, [
        eq("review_id", reviewId), eq("item_id", itemId),
        { field: "kind", operator: "in", value: ["decided", "changed", "cleared"] },
      ]);
      const latest = await eventCursor(tx, [eq("review_id", reviewId)]);
      if (!decisions.decisions.some((decision) => decision.itemId === itemId) ||
          decisionCursor < lastDecision || decisionCursor > latest) throw new ReviewStoreError("stale-decision");
      await tx.upsert({ model: "progress", where,
        conflictTarget: ["review_id", "revision", "item_id"],
        create: { review_id: reviewId, revision, item_id: itemId, status, note }, update: { status, note },
      });
      await appendEvent(tx, reviewId, revision, { kind: "progress", itemId, status, note });
    });
  }

  reply(reviewId: string, revision: number, itemId: string, text: string): Promise<ReviewReply> {
    return this.db.transaction(async (tx) => {
      requireWellFormedText(text, "Reply");
      if (!text.trim()) throw new ReviewStoreError("invalid-input", "Reply cannot be blank");
      const { request } = await currentRevision(tx, reviewId, revision);
      requireItem(request, itemId);
      const row = await tx.create<ReplyRow>({ model: "replies", data: {
        review_id: reviewId, revision, item_id: itemId, text, created_at: new Date().toISOString(),
      } });
      const reply = toReply(row);
      await appendEvent(tx, reviewId, revision, { kind: "reply", ...reply });
      return reply;
    });
  }

  /**
   * Every image ref that any stored revision of any review names, archived reviews included. A ref counts wherever it
   * appears in a request, so a new place for images in the request is covered without a change here.
   */
  referencedImageRefs(): Set<string> {
    const refs = new Set<string>();
    for (const row of this.database.prepare("SELECT request_json FROM revisions").iterate() as Iterable<{ request_json: string }>) {
      for (const match of row.request_json.matchAll(/sha256:[0-9a-f]{64}/g)) refs.add(match[0]);
    }
    return refs;
  }

  /**
   * Records that an export was written to disk so a waiting agent can back it up.
   * Acquires Kysely's serialized connection before starting an immediate SQLite transaction, so it neither nests
   * inside an in-flight adapter transaction nor fails a deferred lock upgrade in WAL mode.
   */
  recordExportReady(
    reviewId: string,
    revision: number,
    scope: ExportReadyScope,
    paths: ExportReadyPaths,
    options: ExportReadyOptions = {},
  ): Promise<number> {
    return this.kysely.connection().execute(async () => this.database.transaction(() => {
      requireWellFormedText(paths.html, "HTML export path");
      requireWellFormedText(paths.json, "JSON export path");
      if (!paths.html.trim() || !paths.json.trim()) {
        throw new ReviewStoreError("invalid-input", "Export paths cannot be blank");
      }
      if (options.sourceSubmitSequence !== undefined &&
          (!Number.isSafeInteger(options.sourceSubmitSequence) || options.sourceSubmitSequence < 1)) {
        throw new ReviewStoreError("invalid-input", "sourceSubmitSequence must be a positive integer");
      }
      if (options.screenshots !== undefined && (!Number.isSafeInteger(options.screenshots) || options.screenshots < 0)) {
        throw new ReviewStoreError("invalid-input", "screenshots must be a non-negative integer");
      }
      const request = existingRevisionSync(this.database, reviewId, revision);
      let normalizedScope: ExportReadyScope;
      let itemId: string | null = null;
      if (scope.kind === "review") {
        normalizedScope = { kind: "review" };
      } else if (scope.kind === "report") {
        requireWellFormedText(scope.itemId, "Report item ID");
        const item = request.items.find((entry) => entry.id === scope.itemId);
        if (!item) throw new ReviewStoreError("unknown-item");
        if (isDecisionItem(item)) {
          throw new ReviewStoreError("invalid-input", `Item "${scope.itemId}" is a decision, not a report`);
        }
        normalizedScope = { kind: "report", itemId: scope.itemId };
        itemId = scope.itemId;
      } else {
        throw new ReviewStoreError("invalid-input", "Export scope must be review or report");
      }
      return appendEventSync(this.database, reviewId, revision, {
        kind: "export_ready",
        itemId,
        scope: normalizedScope,
        paths: { html: paths.html, json: paths.json },
        // Explicit null marks a manual export so callers can distinguish it from an older daemon omitting the field.
        sourceSubmitSequence: options.sourceSubmitSequence ?? null,
        ...(options.screenshots !== undefined ? { screenshots: options.screenshots } : {}),
      });
    }).immediate());
  }

  /** Appends an agent backup status step for a review revision and returns the latest status for that revision. */
  recordBackupStatus(
    reviewId: string,
    revision: number,
    step: BackupStep,
    options: { note?: string; url?: string; exportSequence?: number } = {},
  ): Promise<ReviewBackupStatus> {
    return this.kysely.connection().execute(async () => this.database.transaction(() => {
      if (typeof step !== "string" || !backupSteps.has(step)) {
        throw new ReviewStoreError("invalid-input", `Unknown backup step "${String(step)}". Expected uploading, uploaded, summary_written or failed.`);
      }
      let note: string | undefined;
      if (options.note !== undefined) {
        requireWellFormedText(options.note, "Backup note");
        if (options.note.trim() !== "") note = options.note;
      }
      const url = options.url === undefined ? undefined : validateBackupUrl(options.url);
      if (options.exportSequence !== undefined &&
          (!Number.isSafeInteger(options.exportSequence) || options.exportSequence < 1)) {
        throw new ReviewStoreError("invalid-input", "exportSequence must be a positive integer");
      }
      existingRevisionSync(this.database, reviewId, revision);
      if (options.exportSequence !== undefined) {
        const exportEvent = this.database.prepare(
          "SELECT 1 FROM events WHERE sequence = ? AND review_id = ? AND revision = ? AND kind = 'export_ready'",
        ).get(options.exportSequence, reviewId, revision);
        if (!exportEvent) {
          throw new ReviewStoreError(
            "invalid-input",
            `exportSequence ${options.exportSequence} does not match an export_ready event for review "${reviewId}" revision ${revision}`,
          );
        }
      }
      appendEventSync(this.database, reviewId, revision, {
        kind: "backup_status",
        itemId: null,
        step,
        ...(note !== undefined ? { note } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(options.exportSequence !== undefined ? { exportSequence: options.exportSequence } : {}),
      });
      const rawRows = this.database.prepare(
        "SELECT sequence, review_id, revision, detail_json, created_at FROM events WHERE review_id = ? AND revision = ? AND kind = 'backup_status' ORDER BY sequence ASC",
      ).all(reviewId, revision) as Array<{
        sequence: number; review_id: string; revision: number; detail_json: string; created_at: string;
      }>;
      const backupEvents: EventRow[] = rawRows.map((row) => ({
        ...row, detail_json: JSON.parse(row.detail_json) as ReviewEventDetail,
      }));
      return latestBackupStatus(revision, backupEvents)!;
    }).immediate());
  }

  async listEvents(reviewId: string, afterSequence = 0, limit = 100): Promise<ReviewEvent[]> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new ReviewStoreError("invalid-input", "Invalid event cursor or limit");
    }
    const rows = await this.db.findMany<EventRow>({
      model: "events", where: [eq("review_id", reviewId), { field: "sequence", operator: "gt", value: afterSequence }],
      orderBy: [{ field: "sequence", direction: "asc" }], limit,
    });
    return rows.map((row) => ({
      ...row.detail_json,
      sequence: row.sequence, reviewId: row.review_id, revision: row.revision, createdAt: row.created_at,
    }));
  }
}
