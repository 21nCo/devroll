import type { Adapter, TableSchemaMap } from "@superfunctions/db";
import type Database from "better-sqlite3";

export const reviewTables = {
  reviews: "reviews",
  revisions: "revisions",
  decisions: "decisions",
  progress: "progress",
  replies: "replies",
  events: "events",
  series: "report_series",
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

export async function initializeReviewSchema(db: Adapter): Promise<void> {
  await db.transaction(async ({ rawSql }) => {
    if (!rawSql) throw new Error("Review storage requires the SQLite SQL adapter");
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'submitted')),
        created_at TEXT NOT NULL,
        submitted_at TEXT,
        decision_items INTEGER,
        decision_items_revision INTEGER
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
    ]) await rawSql.execute(statement);
  });
}

/**
 * Adds the decision item count to a library created before it existed, and fills it in for every review once.
 * The list reads this column, so it never has to open the requests.
 */
export function migrateReviewSchema(database: Database.Database): void {
  const columns = new Set((database.prepare("PRAGMA table_info(reviews)").all() as Array<{ name: string }>).map(({ name }) => name));
  if (!columns.has("decision_items")) database.exec("ALTER TABLE reviews ADD COLUMN decision_items INTEGER");
  if (!columns.has("decision_items_revision")) database.exec("ALTER TABLE reviews ADD COLUMN decision_items_revision INTEGER");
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
