import type { TableSchemaMap } from "@superfunctions/db";
import type Database from "better-sqlite3";

export const reviewTables = {
  reviews: "reviews",
  revisions: "revisions",
  decisions: "decisions",
  progress: "progress",
  replies: "replies",
  events: "events",
  series: "report_series",
  seriesArchive: "series_archive",
};

export const reviewJsonSchema = {
  decisions: {
    modelName: reviewTables.decisions,
    fields: { decisions_json: { type: "json", jsonStorageType: "json-text" } },
  },
  events: {
    modelName: reviewTables.events,
    fields: { detail_json: { type: "json", jsonStorageType: "json-text" } },
  },
} satisfies TableSchemaMap;

/**
 * Creates the tables a new library needs and brings an older one up to date, as one transaction that takes the write
 * lock first: two processes opening a library together take turns instead of failing on each other's schema writes.
 */
export function initializeReviewSchema(database: Database.Database): void {
  database.transaction(() => {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'submitted')),
        created_at TEXT NOT NULL,
        submitted_at TEXT,
        decision_items INTEGER,
        decision_items_revision INTEGER,
        archived_at TEXT,
        archived_by TEXT CHECK (archived_by IN ('owner', 'auto')),
        restored_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS revisions (
        review_id TEXT NOT NULL REFERENCES reviews (review_id),
        revision INTEGER NOT NULL,
        request_json TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        PRIMARY KEY (review_id, revision)
      )`,
      `CREATE TABLE IF NOT EXISTS decisions (
        review_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        decisions_json TEXT NOT NULL,
        PRIMARY KEY (review_id, revision),
        FOREIGN KEY (review_id, revision) REFERENCES revisions (review_id, revision)
      )`,
      `CREATE TABLE IF NOT EXISTS progress (
        review_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('working', 'applied')),
        note TEXT,
        PRIMARY KEY (review_id, revision, item_id),
        FOREIGN KEY (review_id, revision) REFERENCES revisions (review_id, revision)
      )`,
      `CREATE TABLE IF NOT EXISTS replies (
        id INTEGER PRIMARY KEY,
        review_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (review_id, revision) REFERENCES revisions (review_id, revision)
      )`,
      `CREATE INDEX IF NOT EXISTS replies_revision ON replies (review_id, revision, id)`,
      `CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        item_id TEXT,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (review_id, revision) REFERENCES revisions (review_id, revision)
      )`,
      `CREATE INDEX IF NOT EXISTS events_cursor ON events (review_id, sequence)`,
      `CREATE INDEX IF NOT EXISTS events_review_item ON events (review_id, item_id, sequence)`,
      // The current revision's report instances by series and day. A day holds one instance of a series.
      // A row counts only while its review is still at the revision it was written for: an older daemon can
      // publish revisions without indexing them.
      `CREATE TABLE IF NOT EXISTS report_series (
        series_id TEXT NOT NULL,
        instance_date TEXT NOT NULL,
        series_title TEXT NOT NULL,
        review_id TEXT NOT NULL REFERENCES reviews (review_id),
        revision INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        item_title TEXT NOT NULL,
        PRIMARY KEY (series_id, instance_date)
      )`,
      `CREATE INDEX IF NOT EXISTS report_series_review ON report_series (review_id)`,
      // A series archived as a whole. The record is dropped when a run of the series is restored or a new run is published.
      `CREATE TABLE IF NOT EXISTS series_archive (
        series_id TEXT PRIMARY KEY NOT NULL,
        archived_at TEXT NOT NULL,
        archived_by TEXT NOT NULL CHECK (archived_by IN ('owner', 'auto'))
      )`,
    ]) database.exec(statement);
    migrateReviewSchema(database);
  }).immediate();
}

/**
 * Adds the decision item count to a library created before it existed, and fills it in for every review once.
 * The list reads this column, so it never has to open the requests.
 */
function migrateReviewSchema(database: Database.Database): void {
  const columns = new Set((database.prepare("PRAGMA table_info(reviews)").all() as Array<{ name: string }>).map(({ name }) => name));
  if (!columns.has("decision_items")) database.exec("ALTER TABLE reviews ADD COLUMN decision_items INTEGER");
  if (!columns.has("decision_items_revision")) database.exec("ALTER TABLE reviews ADD COLUMN decision_items_revision INTEGER");
  // Archiving hides a review from the default list and nothing else. `restored_at` keeps the auto pass from
  // archiving a review again straight after the owner restored it.
  if (!columns.has("archived_at")) database.exec("ALTER TABLE reviews ADD COLUMN archived_at TEXT");
  if (!columns.has("archived_by")) {
    database.exec("ALTER TABLE reviews ADD COLUMN archived_by TEXT CHECK (archived_by IN ('owner', 'auto'))");
  }
  if (!columns.has("restored_at")) database.exec("ALTER TABLE reviews ADD COLUMN restored_at TEXT");
  // A count counts only for the revision it was written with: an older daemon can publish revisions without it.
  // Report items are the only read-only kind (isDecisionItem in the core package).
  database.exec(`UPDATE reviews SET
      decision_items = (
        SELECT COUNT(*) FROM revisions, json_each(revisions.request_json, '$.items') AS item
        WHERE revisions.review_id = reviews.review_id AND revisions.revision = reviews.revision
          AND json_extract(item.value, '$.type') IS NOT 'report'
      ),
      decision_items_revision = revision
    WHERE decision_items IS NULL OR decision_items_revision IS NOT revision`);
}
