import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReviewStore } from "./index.js";

function fixture(revision = 1): ReviewRequest {
  return {
    schema: "diffpanel.review/1",
    reviewId: "weekly-backup",
    revision,
    title: "Weekly backup check",
    ask: "Review the report.",
    requestedBy: { agent: "Test operator" },
    createdAt: "2026-12-20T08:00:00Z",
    groups: [{ id: "ops", title: "Ops" }],
    items: [
      {
        type: "report",
        id: "summary",
        title: "Summary",
        summary: "All green.",
        report: { source: "Test runner", blocks: [{ type: "text", text: "Checks passed." }] },
      },
    ],
  };
}

describe("ReviewStore backup and export_ready events", () => {
  let home: string;
  let store: ReviewStore | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-storage-backup-"));
    store = await ReviewStore.open(home);
    await store.publish(fixture(1));
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    await rm(home, { recursive: true, force: true });
  });

  it("records export_ready for review and report scopes and rejects decision items", async () => {
    const seq1 = await store!.recordExportReady("weekly-backup", 1, { kind: "review" }, {
      html: "/exports/weekly-backup-r1.html", json: "/exports/weekly-backup-r1.json",
    });
    const seq2 = await store!.recordExportReady("weekly-backup", 1, { kind: "report", itemId: "summary" }, {
      html: "/exports/weekly-backup-r1-summary.html", json: "/exports/weekly-backup-r1-summary.json",
    });
    expect(seq2).toBeGreaterThan(seq1);
    const events = await store!.listEvents("weekly-backup", 0, 20);
    expect(events).toMatchObject([
      { kind: "export_ready", itemId: null, scope: { kind: "review" }, paths: { html: "/exports/weekly-backup-r1.html" } },
      { kind: "export_ready", itemId: "summary", scope: { kind: "report", itemId: "summary" } },
    ]);
    await expect(store!.recordExportReady("weekly-backup", 1, { kind: "report", itemId: "missing" }, { html: "/a", json: "/b" }))
      .rejects.toMatchObject({ code: "unknown-item" });
  });

  it("tracks backup_status per revision and resets prior attempt URL on a new upload", async () => {
    expect((await store!.getReview("weekly-backup"))?.backup).toBeNull();
    const firstUrl = "https://example.invalid/row/1";
    await store!.recordBackupStatus("weekly-backup", 1, "uploading");
    await store!.recordBackupStatus("weekly-backup", 1, "uploaded", { url: firstUrl });
    await store!.recordBackupStatus("weekly-backup", 1, "summary_written");
    expect((await store!.getReview("weekly-backup", 1))?.backup).toMatchObject({
      revision: 1, step: "summary_written", url: firstUrl,
    });

    // A fresh upload attempt starts without carrying over the previous attempt's URL.
    await store!.recordBackupStatus("weekly-backup", 1, "uploading", { note: "Retrying backup" });
    const retried = (await store!.getReview("weekly-backup", 1))?.backup;
    expect(retried).toMatchObject({ revision: 1, step: "uploading", note: "Retrying backup" });
    expect(retried?.url).toBeUndefined();

    // Revision 2 starts clean while revision 1 retains its backup status.
    await store!.publish(fixture(2));
    expect((await store!.getReview("weekly-backup"))?.backup).toBeNull();
    expect((await store!.getReview("weekly-backup", 1))?.backup).toMatchObject({ revision: 1, step: "uploading" });
  });

  it("exposes lastExport on getReview and derives failedStage from the attempt's last completed step", async () => {
    expect((await store!.getReview("weekly-backup"))?.lastExport).toBeNull();
    const seq = await store!.recordExportReady("weekly-backup", 1, { kind: "review" }, {
      html: "/exports/weekly-backup-r1.html", json: "/exports/weekly-backup-r1.json",
    });
    expect((await store!.getReview("weekly-backup"))?.lastExport).toMatchObject({
      revision: 1,
      scope: { kind: "review" },
      paths: { html: "/exports/weekly-backup-r1.html", json: "/exports/weekly-backup-r1.json" },
      sequence: seq,
    });

    // An upload that succeeded without a URL, followed by failure, marks summary as the failed stage.
    await store!.recordBackupStatus("weekly-backup", 1, "uploading");
    await store!.recordBackupStatus("weekly-backup", 1, "uploaded");
    const summaryFailed = await store!.recordBackupStatus("weekly-backup", 1, "failed", { note: "Summary failed" });
    expect(summaryFailed).toMatchObject({ step: "failed", failedStage: "summary", note: "Summary failed" });
    expect(summaryFailed.url).toBeUndefined();

    // A fresh upload that already had a destination URL, followed by failure, still marks upload as the failed stage.
    await store!.recordBackupStatus("weekly-backup", 1, "uploading", { url: "https://example.invalid/row/2" });
    const uploadFailed = await store!.recordBackupStatus("weekly-backup", 1, "failed", { note: "Upload failed" });
    expect(uploadFailed).toMatchObject({
      step: "failed", failedStage: "upload", url: "https://example.invalid/row/2", note: "Upload failed",
    });
  });

  it("handles concurrent WAL writes across connections when recording export_ready", async () => {
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(store!.databasePath);
    try {
      raw.pragma("journal_mode = WAL");
    } finally {
      raw.close();
    }
    const second = await ReviewStore.open(home);
    try {
      const results = await Promise.all([
        store!.recordExportReady("weekly-backup", 1, { kind: "review" }, { html: "/a.html", json: "/a.json" }),
        second.recordExportReady("weekly-backup", 1, { kind: "report", itemId: "summary" }, { html: "/b.html", json: "/b.json" }),
        store!.recordBackupStatus("weekly-backup", 1, "uploading"),
      ]);
      expect(results[0]).toBeGreaterThan(0);
      expect(results[1]).toBeGreaterThan(0);
    } finally {
      await second.close();
    }
  });

  it("tracks per-scope exports and serializes immediate writes with Kysely transactions", async () => {
    const revSeq = await store!.recordExportReady("weekly-backup", 1, { kind: "review" }, {
      html: "/exports/r1.html", json: "/exports/r1.json",
    }, { sourceSubmitSequence: 1 });
    const repSeq = await store!.recordExportReady("weekly-backup", 1, { kind: "report", itemId: "summary" }, {
      html: "/exports/r1-summary.html", json: "/exports/r1-summary.json",
    });
    const review = await store!.getReview("weekly-backup");
    expect(review?.exports).toMatchObject([
      { revision: 1, scope: { kind: "review" }, sequence: revSeq, sourceSubmitSequence: 1 },
      { revision: 1, scope: { kind: "report", itemId: "summary" }, sequence: repSeq },
    ]);

    // A rolling-back Kysely transaction on the same store must never roll back a concurrent recordBackupStatus call.
    const internal = store as unknown as { kysely: { transaction(): { execute<T>(fn: () => Promise<T>): Promise<T> } } };
    const failingTx = internal.kysely.transaction().execute(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new Error("rollback");
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const status = await store!.recordBackupStatus("weekly-backup", 1, "uploading", { exportSequence: revSeq });
    await failingTx;
    expect(status).toMatchObject({ step: "uploading", exportSequence: revSeq });
    expect((await store!.getReview("weekly-backup"))?.backup).toMatchObject({ step: "uploading", exportSequence: revSeq });
  });

  it("isolates interleaved per-export backup attempts and rejects unmatched exportSequence", async () => {
    const seqA = await store!.recordExportReady("weekly-backup", 1, { kind: "review" }, { html: "/a.html", json: "/a.json" });
    const seqB = await store!.recordExportReady("weekly-backup", 1, { kind: "report", itemId: "summary" }, { html: "/b.html", json: "/b.json" });

    // Interleave A uploading -> B uploading+uploaded with URL B -> A failing (must not inherit URL B or summary stage).
    await store!.recordBackupStatus("weekly-backup", 1, "uploading", { exportSequence: seqA });
    await store!.recordBackupStatus("weekly-backup", 1, "uploading", { exportSequence: seqB });
    await store!.recordBackupStatus("weekly-backup", 1, "uploaded", { exportSequence: seqB, url: "https://example.invalid/row/b" });
    const failedA = await store!.recordBackupStatus("weekly-backup", 1, "failed", { exportSequence: seqA, note: "A failed" });
    expect(failedA).toMatchObject({ step: "failed", failedStage: "upload", exportSequence: seqA, note: "A failed" });
    expect(failedA.url).toBeUndefined();

    const review = await store!.getReview("weekly-backup");
    expect(review?.exports.find((entry) => entry.sequence === seqA)?.backup).toMatchObject({
      step: "failed", failedStage: "upload", note: "A failed",
    });
    expect(review?.exports.find((entry) => entry.sequence === seqB)?.backup).toMatchObject({
      step: "uploaded", url: "https://example.invalid/row/b",
    });

    // Reject an exportSequence that does not match an export_ready event for this review and revision.
    await expect(store!.recordBackupStatus("weekly-backup", 1, "uploading", { exportSequence: 9999 }))
      .rejects.toMatchObject({ code: "invalid-input" });

    // Untagged follow-up steps after a tagged uploading step inherit that attempt's exportSequence and progress.
    await store!.recordBackupStatus("weekly-backup", 1, "uploading", { exportSequence: seqA });
    await store!.recordBackupStatus("weekly-backup", 1, "uploaded", { url: "https://example.invalid/row/a" });
    const doneA = await store!.recordBackupStatus("weekly-backup", 1, "summary_written");
    expect(doneA).toMatchObject({
      step: "summary_written", exportSequence: seqA, url: "https://example.invalid/row/a",
    });
    expect((await store!.getReview("weekly-backup"))?.exports.find((entry) => entry.sequence === seqA)?.backup).toMatchObject({
      step: "summary_written", exportSequence: seqA, url: "https://example.invalid/row/a",
    });
  });

  it("rejects unknown backup steps, malformed URLs and non-http(s) URLs", async () => {
    await expect(store!.recordBackupStatus("weekly-backup", 1, "bogus" as never))
      .rejects.toMatchObject({ code: "invalid-input" });
    for (const url of ["javascript:alert(1)", "https:example.invalid/backup", " https://example.invalid/row/1 "]) {
      await expect(store!.recordBackupStatus("weekly-backup", 1, "uploaded", { url }))
        .rejects.toMatchObject({ code: "invalid-input" });
    }
  });
});
