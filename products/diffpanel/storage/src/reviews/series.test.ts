import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { ReviewStore, ReviewStoreError } from "./index.js";

const daily = { id: "daily-status", title: "Daily status" };
const weekly = { id: "weekly-pulse", title: "Weekly Pulse" };

function request(
  reviewId: string, revision: number, reports: { series?: typeof daily; instanceDate?: string; title?: string }[],
): ReviewRequest {
  return {
    schema: "diffpanel.review/1", reviewId, revision, title: `Review ${reviewId}`, ask: "Read it.",
    requestedBy: { agent: "Test agent" }, createdAt: "2026-04-01T09:30:00Z", groups: [],
    items: reports.map(({ series, instanceDate, title }, index) => ({
      id: `report-${index}`, type: "report" as const, title: title ?? `Report ${index}`, summary: "Ran.",
      report: { source: "Test routine", blocks: [], ...(series && { series }), ...(instanceDate && { instanceDate }) },
    })),
  };
}

describe("report series in the review library", () => {
  let store: ReviewStore;

  beforeEach(async () => {
    vi.stubEnv("DIFFPANEL_HOME", await mkdtemp(join(tmpdir(), "diffpanel-series-")));
    store = await ReviewStore.open();
  });

  afterEach(async () => {
    const { databasePath } = store;
    await store.close();
    await rm(join(databasePath, ".."), { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("returns the instances of one series newest first, whatever order they were published in", async () => {
    await store.publish(request("status-2", 1, [{ series: daily, instanceDate: "2026-04-02", title: "Second" }]));
    await store.publish(request("status-3", 1, [{ series: daily, instanceDate: "2026-04-03", title: "Third" }]));
    await store.publish(request("status-1", 1, [{ series: daily, instanceDate: "2026-03-31", title: "First" }]));
    expect(await store.listSeries(daily.id)).toEqual({
      id: daily.id,
      title: daily.title,
      instances: [
        { reviewId: "status-3", itemId: "report-0", title: "Third", date: "2026-04-03" },
        { reviewId: "status-2", itemId: "report-0", title: "Second", date: "2026-04-02" },
        { reviewId: "status-1", itemId: "report-0", title: "First", date: "2026-03-31" },
      ],
    });
  });

  it("keeps two series apart and skips reports with no series or no date", async () => {
    await store.publish(request("mixed", 1, [
      { series: daily, instanceDate: "2026-04-01" },
      { series: weekly, instanceDate: "2026-04-01" },
      { series: weekly },
      {},
    ]));
    expect((await store.listSeries(daily.id)).instances.map(({ itemId }) => itemId)).toEqual(["report-0"]);
    expect((await store.listSeries(weekly.id)).instances.map(({ itemId }) => itemId)).toEqual(["report-1"]);
  });

  it("returns an empty list for a series the library does not hold", async () => {
    expect(await store.listSeries("nothing-here")).toEqual({ id: "nothing-here", title: null, instances: [] });
  });

  it("rejects a second instance of a series on one date, naming the series and the date", async () => {
    await store.publish(request("status-a", 1, [{ series: daily, instanceDate: "2026-04-01" }]));
    const failure = await store.publish(request("status-b", 1, [{ series: daily, instanceDate: "2026-04-01" }])).catch((error) => error);
    expect(failure).toBeInstanceOf(ReviewStoreError);
    expect(failure.code).toBe("series-instance-conflict");
    expect(failure.message).toBe("Series daily-status already has an instance on 2026-04-01");
    // The refused review left nothing behind.
    expect(await store.getReview("status-b")).toBeNull();
    expect((await store.listSeries(daily.id)).instances).toHaveLength(1);
  });

  it("lets a new revision of a review keep, move or drop its instance", async () => {
    await store.publish(request("status", 1, [{ series: daily, instanceDate: "2026-04-01", title: "Old" }]));
    await store.publish(request("status", 2, [{ series: daily, instanceDate: "2026-04-01", title: "Same day again" }]));
    expect((await store.listSeries(daily.id)).instances).toEqual([
      { reviewId: "status", itemId: "report-0", title: "Same day again", date: "2026-04-01" },
    ]);
    await store.publish(request("status", 3, [{ series: daily, instanceDate: "2026-04-02" }]));
    expect((await store.listSeries(daily.id)).instances.map(({ date }) => date)).toEqual(["2026-04-02"]);
    // The day it left is free for another review.
    await store.publish(request("other", 1, [{ series: daily, instanceDate: "2026-04-01" }]));
    await store.publish(request("status", 4, [{}]));
    expect((await store.listSeries(daily.id)).instances.map(({ reviewId }) => reviewId)).toEqual(["other"]);
  });

  it("accepts the same revision again without touching the series", async () => {
    const same = request("status", 1, [{ series: daily, instanceDate: "2026-04-01" }]);
    await store.publish(same);
    await store.publish(same);
    expect((await store.listSeries(daily.id)).instances).toHaveLength(1);
  });

  it("holds the series across a reopen of the library", async () => {
    await store.publish(request("status", 1, [{ series: daily, instanceDate: "2026-04-01" }]));
    await store.close();
    store = await ReviewStore.open();
    expect((await store.listSeries(daily.id)).instances).toHaveLength(1);
  });

  it("lists a review with the series and date of its first report instance, and no series for a review with none", async () => {
    await store.publish(request("status-1", 1, [{ series: daily, instanceDate: "2026-04-01" }]));
    await store.publish(request("two-series", 1, [{ series: weekly, instanceDate: "2026-04-02" }, { series: daily, instanceDate: "2026-04-02" }]));
    await store.publish(request("one-off", 1, [{}]));
    const listed = await store.listReviews();
    const byId = Object.fromEntries(listed.map((review) => [review.reviewId, review]));
    expect(byId["status-1"]).toMatchObject({ series: daily, instanceDate: "2026-04-01" });
    expect(byId["two-series"]).toMatchObject({ series: weekly, instanceDate: "2026-04-02" });
    expect(byId["one-off"]).not.toHaveProperty("series");
    expect(byId["one-off"]).not.toHaveProperty("instanceDate");
  });

  it("retires an instance whose review an older daemon moved to a newer revision, and frees its day", async () => {
    await store.publish(request("status-1", 1, [{ series: daily, instanceDate: "2026-04-01" }]));
    // An older daemon publishes revisions without indexing them: the review's revision moves, the series row stays.
    const raw = new Database(store.databasePath);
    raw.prepare("UPDATE reviews SET revision = 2 WHERE review_id = ?").run("status-1");
    raw.close();
    expect((await store.listSeries(daily.id)).instances).toEqual([]);
    expect((await store.listReviews()).find(({ reviewId }) => reviewId === "status-1")).not.toHaveProperty("series");
    await expect(store.publish(request("status-2", 1, [{ series: daily, instanceDate: "2026-04-01" }]))).resolves.toBeTruthy();
    expect((await store.listSeries(daily.id)).instances.map(({ reviewId }) => reviewId)).toEqual(["status-2"]);
  });

  it("refuses a series ID or title that is not well-formed Unicode text", async () => {
    const lone = String.fromCharCode(0xd800);
    for (const bad of [{ id: `lone-${lone}`, title: "Fine" }, { id: "fine", title: `Lone ${lone}` }]) {
      await expect(store.publish(request("bad", 1, [{ series: bad, instanceDate: "2026-04-01" }]))).rejects.toMatchObject({ code: "invalid-input" });
    }
    expect(await store.listReviews()).toEqual([]);
  });

  it("checks the series ID of an undated report too, and refuses one too long for its list URL", async () => {
    const lone = String.fromCharCode(0xd800);
    await expect(store.publish(request("undated", 1, [{ series: { id: `lone-${lone}`, title: "Fine" } }]))).rejects.toMatchObject({ code: "invalid-input" });
    const long = { id: "\u754c".repeat(2000), title: "Long" };
    await expect(store.publish(request("long", 1, [{ series: long, instanceDate: "2026-04-01" }]))).rejects.toMatchObject({ code: "invalid-input" });
    await expect(store.publish(request("fine", 1, [{ series: { id: "界".repeat(40), title: "Fine" }, instanceDate: "2026-04-01" }]))).resolves.toBeTruthy();
    expect(await store.listReviews()).toHaveLength(1);
  });
});
