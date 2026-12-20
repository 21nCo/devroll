import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewStore, ReviewStoreError } from "./index.js";

const accept = { id: "ship", kind: "accept", label: "Ship", outcome: "Include it." } as const;
const later = { id: "hold", kind: "later", label: "Hold", outcome: "Schedule it later." } as const;
const daily = { id: "daily-status", title: "Daily status" };
const weekly = { id: "weekly-pulse", title: "Weekly Pulse" };
const created = "2026-01-01T09:00:00Z";
const now = new Date("2026-03-01T00:00:00Z");

function base(reviewId: string, revision: number): Omit<ReviewRequest, "items"> {
  return {
    schema: "diffpanel.review/1", reviewId, revision, title: `Review ${reviewId}`, ask: "Choose.",
    requestedBy: { agent: "Test agent" }, createdAt: created, groups: [{ id: "g", title: "Group" }],
  };
}

function decisionReview(reviewId: string, revision = 1): ReviewRequest {
  return {
    ...base(reviewId, revision),
    items: [{
      id: "one", title: "One", group: "g", summary: "Pick.", actions: [accept, later], recommended: accept.id,
      recommendationReason: "Ready.", comment: { requiredFor: [] }, basis: [],
    }],
  };
}

function reportReview(
  reviewId: string, reports: { series?: typeof daily; instanceDate?: string }[] = [{}], revision = 1,
): ReviewRequest {
  return {
    ...base(reviewId, revision),
    items: reports.map(({ series, instanceDate }, index) => ({
      id: `report-${index}`, type: "report" as const, title: `Report ${index}`, summary: "Ran.",
      report: { source: "Test routine", blocks: [], ...(series && { series }), ...(instanceDate && { instanceDate }) },
    })),
  };
}

describe("archiving reviews, reports and series", () => {
  let home: string;
  let store: ReviewStore;
  const opened: ReviewStore[] = [];

  async function open(): Promise<ReviewStore> {
    const next = await ReviewStore.open();
    opened.push(next);
    return next;
  }

  /** A review submitted on the given day. */
  async function submitted(reviewId: string, submittedAt: string): Promise<void> {
    await store.publish(decisionReview(reviewId));
    await store.applyDecision(reviewId, 1, { type: "decide", itemId: "one", actionId: accept.id, decidedAt: submittedAt });
    await store.applyDecision(reviewId, 1, { type: "submit", submittedAt });
  }

  /** A report review whose reports were all read on the given days, or left unread for `null`. */
  async function reports(reviewId: string, readAt: Array<string | null>): Promise<void> {
    await store.publish(reportReview(reviewId, readAt.map(() => ({}))));
    for (const [index, at] of readAt.entries()) {
      if (at) await store.applyDecision(reviewId, 1, { type: "read-report", itemId: `report-${index}`, at });
    }
  }

  async function archivedIds(): Promise<string[]> {
    return (await store.listReviews(undefined, { includeArchived: true })).filter((review) => review.archivedAt)
      .map((review) => review.reviewId).sort();
  }

  function rawDatabase<T>(use: (database: Database.Database) => T): T {
    const database = new Database(store.databasePath);
    try {
      return use(database);
    } finally {
      database.close();
    }
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-archive-"));
    vi.stubEnv("DIFFPANEL_HOME", home);
    store = await open();
  });

  afterEach(async () => {
    try {
      await Promise.all(opened.splice(0).map((each) => each.close()));
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("archives and restores a review without deleting it, and reads and events keep working", async () => {
    await store.publish(decisionReview("alpha"));
    await store.publish(decisionReview("beta"));
    await store.archiveReview("alpha");

    expect((await store.listReviews()).map(({ reviewId }) => reviewId)).toEqual(["beta"]);
    const all = await store.listReviews(undefined, { includeArchived: true });
    expect(all.map(({ reviewId }) => reviewId)).toEqual(["alpha", "beta"]);
    expect(all[0]).toMatchObject({ reviewId: "alpha", archivedBy: "owner", archivedAt: expect.any(String) });
    expect(all[1]).not.toHaveProperty("archivedAt");
    expect(await store.listReviews("open")).toHaveLength(1);

    // get_decisions, the waits and later decisions behave as for a live review.
    expect((await store.getReview("alpha"))?.decisions.state).toBe("open");
    const decided = await store.applyDecision("alpha", 1, { type: "decide", itemId: "one", actionId: accept.id, decidedAt: created });
    expect(decided).toMatchObject({ ok: true, cursor: 1 });
    expect(await store.listEvents("alpha")).toHaveLength(1);

    await store.unarchiveReview("alpha");
    expect((await store.listReviews()).map(({ reviewId }) => reviewId)).toEqual(["alpha", "beta"]);
    expect((await store.listReviews())[0]).not.toHaveProperty("archivedAt");
    expect(await store.getReview("alpha")).not.toBeNull();
  });

  it("keeps the first archive time when a review is archived twice, and refuses an unknown review", async () => {
    await store.publish(decisionReview("alpha"));
    await store.archiveReview("alpha");
    const [first] = await store.listReviews(undefined, { includeArchived: true });
    await store.archiveReview("alpha");
    expect((await store.listReviews(undefined, { includeArchived: true }))[0]?.archivedAt).toBe(first?.archivedAt);
    await store.unarchiveReview("alpha");
    await store.unarchiveReview("alpha");
    for (const action of [store.archiveReview("missing"), store.unarchiveReview("missing")]) {
      await expect(action).rejects.toMatchObject({ code: "review-not-found" });
    }
    expect(await archivedIds()).toEqual([]);
  });

  it("brings an archived review back to the list when a new revision is published", async () => {
    await store.publish(decisionReview("alpha"));
    await store.archiveReview("alpha");
    await store.publish(decisionReview("alpha", 2));
    expect((await store.listReviews()).map(({ reviewId, revision }) => ({ reviewId, revision }))).toEqual([{ reviewId: "alpha", revision: 2 }]);
  });

  it("archives and restores a report set with its reports", async () => {
    await reports("monday", [created, null]);
    await store.archiveReview("monday");
    expect(await store.listReviews()).toEqual([]);
    expect((await store.getReview("monday"))?.decisions.reports).toHaveLength(2);
    await store.unarchiveReview("monday");
    expect(await store.listReviews()).toHaveLength(1);
  });

  describe("series", () => {
    async function publishRuns(): Promise<void> {
      await store.publish(reportReview("status-1", [{ series: daily, instanceDate: "2026-02-01" }]));
      await store.publish(reportReview("status-2", [{ series: daily, instanceDate: "2026-02-02" }]));
      await store.publish(reportReview("status-3", [{ series: daily, instanceDate: "2026-02-03" }]));
      await store.publish(reportReview("pulse-1", [{ series: weekly, instanceDate: "2026-02-02" }]));
    }

    it("archives every run of a series and no other review, and restores them", async () => {
      await publishRuns();
      expect(await store.archiveSeries(daily.id)).toEqual({ reviewIds: ["status-1", "status-2", "status-3"] });
      expect((await store.listReviews()).map(({ reviewId }) => reviewId)).toEqual(["pulse-1"]);

      const archived = await store.listSeries(daily.id);
      expect(archived).toMatchObject({ archivedBy: "owner", archivedAt: expect.any(String) });
      expect(archived.instances).toHaveLength(3);
      expect(archived.instances.every((instance) => instance.archivedBy === "owner")).toBe(true);
      expect(await store.listSeries(weekly.id)).not.toHaveProperty("archivedAt");

      expect(await store.unarchiveSeries(daily.id)).toEqual({ reviewIds: ["status-1", "status-2", "status-3"] });
      expect(await archivedIds()).toEqual([]);
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
    });

    it("leaves a run archived on its own archived, and restoring one run ends the series archive", async () => {
      await publishRuns();
      await store.archiveReview("status-1");
      await store.archiveSeries(daily.id);
      const [first] = (await store.listSeries(daily.id)).instances.filter(({ reviewId }) => reviewId === "status-1");
      expect(first?.archivedBy).toBe("owner");

      await store.unarchiveReview("status-2");
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      expect(await archivedIds()).toEqual(["status-1", "status-3"]);
    });

    it("makes the series live again when a new run is published", async () => {
      await publishRuns();
      await store.archiveSeries(daily.id);
      await store.publish(reportReview("status-4", [{ series: daily, instanceDate: "2026-02-04" }]));
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      expect((await store.listReviews()).map(({ reviewId }) => reviewId)).toEqual(["pulse-1", "status-4"]);
    });

    it("keeps the time a series was first archived when it is archived again", async () => {
      await publishRuns();
      await store.archiveSeries(daily.id);
      const first = (await store.listSeries(daily.id)).archivedAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.archiveSeries(daily.id);
      expect((await store.listSeries(daily.id)).archivedAt).toBe(first);
    });

    it("lists a review once when it holds several runs of the series", async () => {
      await store.publish(reportReview("multi", [{ series: daily, instanceDate: "2026-02-01" }, { series: daily, instanceDate: "2026-02-02" }]));
      expect(await store.archiveSeries(daily.id)).toEqual({ reviewIds: ["multi"] });
      expect(await store.unarchiveSeries(daily.id)).toEqual({ reviewIds: ["multi"] });
    });

    it("ends the series archive when a run is revised, until the series is archived again", async () => {
      await publishRuns();
      await store.archiveSeries(daily.id);
      await store.publish(reportReview("status-1", [{ series: daily, instanceDate: "2026-02-01" }], 2));
      // The revised run came back to the list, so the series is no longer archived through and through.
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      // Archived again on its own, after the series was: that is not the series archived as a whole.
      await store.archiveReview("status-1");
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      await store.archiveSeries(daily.id);
      expect(await store.listSeries(daily.id)).toMatchObject({ archivedBy: "owner" });
    });

    it("does not bring an old series archive back when a run published after it is archived", async () => {
      await publishRuns();
      await store.archiveSeries(daily.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.publish(reportReview("status-4", [{ series: daily, instanceDate: "2026-02-04" }]));
      await store.archiveReview("status-4");
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      await new Promise((resolve) => setTimeout(resolve, 5));
      const before = await store.archiveSeries(daily.id);
      expect(before.reviewIds).toHaveLength(4);
      expect(await store.listSeries(daily.id)).toMatchObject({ archivedBy: "owner" });
    });

    it("restores both series of a review that holds runs of two series", async () => {
      await store.publish(reportReview("both", [{ series: daily, instanceDate: "2026-02-01" }, { series: weekly, instanceDate: "2026-02-01" }]));
      await store.archiveSeries(daily.id);
      await store.archiveSeries(weekly.id);
      await store.unarchiveReview("both");
      expect(await store.listSeries(daily.id)).not.toHaveProperty("archivedAt");
      expect(await store.listSeries(weekly.id)).not.toHaveProperty("archivedAt");
    });

    it("refuses a series the library does not hold and changes nothing", async () => {
      await publishRuns();
      await expect(store.archiveSeries("unknown")).rejects.toBeInstanceOf(ReviewStoreError);
      await expect(store.unarchiveSeries("unknown")).rejects.toMatchObject({ code: "series-not-found" });
      expect(await archivedIds()).toEqual([]);
    });
  });

  describe("auto pass", () => {
    async function library(): Promise<void> {
      await submitted("submitted-old", "2026-01-10T00:00:00Z");
      await submitted("submitted-recent", "2026-02-10T00:00:00Z");
      await store.publish(decisionReview("open-old"));
      await reports("read-old", ["2026-01-10T00:00:00Z"]);
      await reports("set-read-old", ["2026-01-05T00:00:00Z", "2026-01-10T00:00:00Z"]);
      await reports("read-recent", ["2026-02-25T00:00:00Z"]);
      await reports("set-one-unread", ["2026-01-10T00:00:00Z", null]);
      await reports("unread", [null]);
      // A decision item that nobody decided keeps the review open, however old and read its reports are.
      await store.publish({
        ...decisionReview("mixed-open"),
        items: [...decisionReview("mixed-open").items, ...reportReview("mixed-open", [{}]).items.map((item) => ({ ...item, id: "mixed-report" }))],
      });
      await store.applyDecision("mixed-open", 1, { type: "read-report", itemId: "mixed-report", at: "2026-01-02T00:00:00Z" });
    }

    it("moves only submitted reviews and read reports older than the setting, as auto", async () => {
      await library();
      const result = await store.autoArchive({ olderThanDays: 30, now });
      expect(result.archivedReviewIds).toEqual(["read-old", "set-read-old", "submitted-old"]);
      expect(await archivedIds()).toEqual(["read-old", "set-read-old", "submitted-old"]);
      const moved = (await store.listReviews(undefined, { includeArchived: true })).filter((review) => review.archivedAt);
      expect(moved.every((review) => review.archivedBy === "auto" && review.archivedAt === now.toISOString())).toBe(true);
      expect(await store.getReview("submitted-old")).not.toBeNull();
    });

    it("uses the setting: 14 days takes the newer review, 90 days and never take none", async () => {
      await library();
      expect((await store.autoArchive({ olderThanDays: 90, now })).archivedReviewIds).toEqual([]);
      expect((await store.autoArchive({ olderThanDays: null, now })).archivedReviewIds).toEqual([]);
      expect((await store.autoArchive({ olderThanDays: 14, now })).archivedReviewIds)
        .toEqual(["read-old", "set-read-old", "submitted-old", "submitted-recent"]);
      await expect(store.autoArchive({ olderThanDays: 7 as 14, now })).rejects.toMatchObject({ code: "invalid-input" });
    });

    it("keeps what the owner archived and leaves it as owner", async () => {
      await library();
      await store.archiveReview("submitted-old");
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual(["read-old", "set-read-old"]);
      const owned = (await store.listReviews(undefined, { includeArchived: true })).find(({ reviewId }) => reviewId === "submitted-old");
      expect(owned?.archivedBy).toBe("owner");
    });

    it("does not take a restored review back until it is old again from the restore", async () => {
      await library();
      await store.autoArchive({ now });
      await store.unarchiveReview("submitted-old");
      // The restore time is the real clock, so the fixture dates above are old at any "now" past it.
      const restored = new Date();
      expect((await store.autoArchive({ now: restored })).archivedReviewIds).not.toContain("submitted-old");
      expect((await store.autoArchive({ now: new Date(restored.getTime() + 29 * 86_400_000) })).archivedReviewIds)
        .not.toContain("submitted-old");
      expect((await store.autoArchive({ now: new Date(restored.getTime() + 31 * 86_400_000) })).archivedReviewIds)
        .toContain("submitted-old");
    });

    it("moves a submitted review that also holds reports only once every report is read", async () => {
      const mixed = { ...decisionReview("mixed-submitted"), items: [
        ...decisionReview("mixed-submitted").items, ...reportReview("x", [{}]).items.map((item) => ({ ...item, id: "mixed-report" })),
      ] };
      await store.publish(mixed);
      await store.applyDecision("mixed-submitted", 1, { type: "decide", itemId: "one", actionId: accept.id, decidedAt: created });
      await store.applyDecision("mixed-submitted", 1, { type: "submit", submittedAt: "2026-01-10T00:00:00Z" });
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual([]);
      // Read after the submit: the age counts from the later of the two.
      await store.applyDecision("mixed-submitted", 1, { type: "read-report", itemId: "mixed-report", at: "2026-02-20T00:00:00Z" });
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual([]);
      expect((await store.autoArchive({ now: new Date("2026-03-25T00:00:00Z") })).archivedReviewIds).toEqual(["mixed-submitted"]);
    });

    it("classifies a review by its current request, not by the stored count", async () => {
      await reports("read-old", ["2026-01-10T00:00:00Z"]);
      await submitted("submitted-old", "2026-01-10T00:00:00Z");
      rawDatabase((database) => database.exec(`UPDATE reviews SET decision_items = 1 WHERE review_id = 'read-old';
        UPDATE reviews SET decision_items = 0 WHERE review_id = 'submitted-old'`));
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual(["read-old", "submitted-old"]);
    });

    it("does not take a review that was reopened or published again after it was chosen", async () => {
      await submitted("reopened", "2026-01-10T00:00:00Z");
      await store.applyDecision("reopened", 1, { type: "reopen" });
      await store.publish(reportReview("republished", [{}]));
      await store.applyDecision("republished", 1, { type: "read-report", itemId: "report-0", at: "2026-01-10T00:00:00Z" });
      await store.publish(reportReview("republished", [{}, {}], 2));
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual([]);
    });

    it("gives the same result when two processes run it at once", async () => {
      await library();
      // The two connections write while the other reads, as two serve processes do.
      rawDatabase((database) => database.pragma("journal_mode = WAL"));
      const other = await open();
      const [first, second] = await Promise.all([store.autoArchive({ now }), other.autoArchive({ now })]);
      expect([...first.archivedReviewIds, ...second.archivedReviewIds].sort()).toEqual(["read-old", "set-read-old", "submitted-old"]);
      expect(await archivedIds()).toEqual(["read-old", "set-read-old", "submitted-old"]);
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual([]);
    });

    it("leaves whole reviews when a pass stops partway, and the next pass finishes", async () => {
      await submitted("a-review", "2026-01-10T00:00:00Z");
      await submitted("b-review", "2026-01-10T00:00:00Z");
      await submitted("c-review", "2026-01-10T00:00:00Z");
      rawDatabase((database) => database.exec(`CREATE TRIGGER stop_pass BEFORE UPDATE ON reviews
        WHEN NEW.review_id = 'b-review' AND NEW.archived_by IS 'auto' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`));
      await expect(store.autoArchive({ now })).rejects.toThrow("interrupted");
      expect(await archivedIds()).toEqual(["a-review"]);
      const [a, b, c] = await Promise.all(["a-review", "b-review", "c-review"].map((id) => store.getReview(id)));
      expect([a, b, c].every((review) => review?.decisions.state === "submitted")).toBe(true);

      rawDatabase((database) => database.exec("DROP TRIGGER stop_pass"));
      expect((await store.autoArchive({ now })).archivedReviewIds).toEqual(["b-review", "c-review"]);
      expect(await archivedIds()).toEqual(["a-review", "b-review", "c-review"]);
    });
  });

  describe("migration", () => {
    async function legacyLibrary(): Promise<void> {
      await submitted("old-review", "2026-01-10T00:00:00Z");
      await store.close();
      rawDatabase((database) => database.exec(`DROP TABLE series_archive;
        ALTER TABLE reviews DROP COLUMN archived_at; ALTER TABLE reviews DROP COLUMN archived_by; ALTER TABLE reviews DROP COLUMN restored_at`));
    }

    it("upgrades an existing library, keeps its reviews and is a no-op the next time", async () => {
      await legacyLibrary();
      store = await open();
      expect((await store.listReviews()).map(({ reviewId }) => reviewId)).toEqual(["old-review"]);
      await store.archiveReview("old-review");
      expect(await archivedIds()).toEqual(["old-review"]);
      await store.archiveSeries("none").catch(() => undefined);

      await store.close();
      store = await open();
      expect(await archivedIds()).toEqual(["old-review"]);
      expect(rawDatabase((database) => database.prepare("PRAGMA table_info(reviews)").all()
        .filter((column) => ["archived_at", "archived_by", "restored_at"].includes((column as { name: string }).name)))).toHaveLength(3);
    });

    it("lets two processes open an old library together", async () => {
      await legacyLibrary();
      const [first, second] = await Promise.all([ReviewStore.open(), ReviewStore.open()]);
      opened.push(first, second);
      expect(await first.listReviews()).toHaveLength(1);
      expect(await second.listReviews()).toHaveLength(1);
      store = first;
    });
  });
});
