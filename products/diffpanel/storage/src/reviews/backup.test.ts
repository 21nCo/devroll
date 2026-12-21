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

  it("rejects unknown backup steps and non-http(s) URLs", async () => {
    await expect(store!.recordBackupStatus("weekly-backup", 1, "bogus" as never))
      .rejects.toMatchObject({ code: "invalid-input" });
    await expect(store!.recordBackupStatus("weekly-backup", 1, "uploaded", { url: "javascript:alert(1)" }))
      .rejects.toMatchObject({ code: "invalid-input" });
  });
});
