import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { hashReviewSnapshot, type ReviewDecisionItem, type ReviewRequest, type ReviewRequestItem } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssetStore } from "../assets/asset-store.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { ReviewStore, ReviewStoreError, type StoredDecisionOperation } from "./index.js";

const reviewId = "release-checklist";
const time = "2026-04-01T09:30:00Z";
const accept = { id: "ship", kind: "accept", label: "Ship", outcome: "Include it in the release." } as const;
const later = { id: "hold", kind: "later", label: "Hold", outcome: "Schedule a later release." } as const;

function item(id: string): ReviewRequestItem {
  return {
    id, title: `Check ${id}`, group: "release", summary: `Verify the ${id} release step.`,
    actions: [accept, later], recommended: accept.id, recommendationReason: "Ready for the next release.",
    comment: { requiredFor: [later.id] }, basis: [],
  };
}

function request(revision = 1, items = [item("docs"), item("fixtures"), item("changelog")]): ReviewRequest {
  return {
    schema: "diffpanel.review/1", reviewId, revision, title: "Release checklist",
    ask: "Choose what to include in the release.", requestedBy: { agent: "Test release agent" },
    createdAt: time, groups: [{ id: "release", title: "Release steps" }], items,
  };
}

function decide(itemId: string) {
  return { type: "decide", itemId, actionId: accept.id, decidedAt: time } as const;
}

describe("ReviewStore", () => {
  let home: string;
  let store: ReviewStore | undefined;

  async function reopen(): Promise<ReviewStore> {
    await store?.close();
    store = undefined;
    store = await ReviewStore.open();
    return store;
  }

  async function publishReview(): Promise<ReviewStore> {
    const db = await reopen();
    await db.publish(request());
    return db;
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-reviews-"));
    vi.stubEnv("DIFFPANEL_HOME", home);
  });

  afterEach(async () => {
    try {
      await store?.close();
    } finally {
      store = undefined;
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reopens the published request, explicit and bulk decisions, and submission", async () => {
    let db = await reopen();
    const input = request();
    const snapshot = await hashReviewSnapshot(input);
    expect(db.databasePath).toBe(join(await realpath(home), "reviews.sqlite"));
    expect(await db.publish(input, ["changelog"])).toEqual({ reviewId, revision: 1, snapshot });
    await db.applyDecision(reviewId, 1, decide("docs"));
    await db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time });
    await db.applyDecision(reviewId, 1, { type: "submit", submittedAt: time });

    db = await reopen();
    const stored = await db.getReview(reviewId);
    expect(stored?.request).toEqual(input);
    expect(stored?.decisions).toMatchObject({
      snapshot, state: "submitted", submittedAt: time,
      decisions: [{ itemId: "docs", via: "item" }, { itemId: "fixtures", via: "accept-rest" }],
      open: ["changelog"], stale: ["changelog"], summary: "2 of 3 decided: 2 ship; 1 still open.",
    });
    expect(await db.listReviews("submitted")).toMatchObject([{ reviewId, revision: 1, submittedAt: time }]);
    expect(await db.listReviews("open")).toEqual([]);
    expect(await db.applyDecision(reviewId, 1, { type: "clear", itemId: "docs" }))
      .toEqual({ ok: false, reason: "review-submitted" });

    const events = await db.listEvents(reviewId);
    expect(events.map(({ kind, itemId }) => [kind, itemId])).toEqual([
      ["decided", "docs"], ["decided", "fixtures"], ["submitted", null],
    ]);
    expect(stored?.cursor).toBe(events.at(-1)?.sequence);
  });

  it("rolls back the decisions and the first event when a later event insert fails", async () => {
    let db = await publishReview();

    // Force SQLite to abort the second event insert, after the decisions and first event were written.
    const fault = new Database(db.databasePath);
    try {
      fault.exec(`CREATE TRIGGER fail_fixture_event BEFORE INSERT ON events
        WHEN NEW.kind = 'decided' AND NEW.item_id = 'fixtures'
        BEGIN SELECT RAISE(ABORT, 'test event failure'); END`);
      await expect(db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time })).rejects.toThrow("test event failure");
      fault.exec("DROP TRIGGER fail_fixture_event");
    } finally {
      fault.close();
    }

    db = await reopen();
    expect(await db.listEvents(reviewId)).toEqual([]);
    expect((await db.getReview(reviewId))?.decisions).toMatchObject({
      decisions: [], open: ["docs", "fixtures", "changelog"],
    });
    expect(await db.applyDecision(reviewId, 1, decide("fixtures"))).toMatchObject({ ok: true });
  });

  it("pages events in sequence and resumes from the same cursor after a restart", async () => {
    let db = await publishReview();
    const other = "separate-review";
    await db.publish({ ...request(), reviewId: other });
    await db.applyDecision(reviewId, 1, decide("docs"));
    await db.applyDecision(other, 1, decide("docs"));
    await db.applyDecision(reviewId, 1, {
      ...decide("docs"), type: "change", actionId: later.id, comment: "Schedule the docs for the follow-up.",
    });
    const [first] = await db.listEvents(reviewId, 0, 1);
    if (!first) throw new Error("Expected the first decision event");
    const [second] = await db.listEvents(reviewId, first.sequence, 1);
    if (!second) throw new Error("Expected the changed decision event");
    expect(second).toMatchObject({ kind: "changed", decision: { actionId: later.id } });
    const [otherEvent] = await db.listEvents(other);
    expect(otherEvent?.sequence).toBeGreaterThan(first.sequence);
    expect(second.sequence).toBeGreaterThan(otherEvent!.sequence);

    db = await reopen();
    await db.applyDecision(reviewId, 1, { type: "clear", itemId: "docs" });
    await db.requestRefresh(reviewId, 1, "docs");
    await db.applyDecision(other, 1, { type: "submit", submittedAt: time });
    await db.applyDecision(other, 1, { type: "reopen" });
    const tail = await db.listEvents(reviewId, second.sequence);
    expect(tail.map(({ kind }) => kind)).toEqual(["cleared", "refresh_requested"]);
    const [third, fourth] = tail;
    expect(third?.sequence).toBeGreaterThan(second.sequence);
    expect(fourth?.sequence).toBeGreaterThan(third!.sequence);
    expect((await db.listEvents(other, otherEvent!.sequence)).map(({ kind }) => kind)).toEqual(["submitted", "reopened"]);
    expect((await db.getReview(other))?.decisions.state).toBe("open");
  });

  it("keeps old revisions and carries only decisions on unchanged items", async () => {
    let db = await publishReview();
    await db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time });
    const oldDecision = (await db.getReview(reviewId))!;
    await db.applyDecision(reviewId, 1, {
      ...decide("docs"), type: "change", actionId: later.id, comment: "Move the docs to the follow-up.",
    });
    const revision = request(2, [item("docs"), { ...item("fixtures"), summary: "Revised fixture scope." }, item("scripts")]);
    await db.applyDecision(reviewId, 1, { type: "submit", submittedAt: time });
    await expect(db.publish(revision)).rejects.toMatchObject({ code: "review-submitted" });
    await db.applyDecision(reviewId, 1, { type: "reopen" });
    const previous = await db.getReview(reviewId, 1);
    const receipt = await db.publish(revision);
    expect(await db.publish(revision)).toEqual(receipt);
    await expect(db.publish({ ...revision, title: "Conflicting revision" })).rejects.toMatchObject({ code: "revision-conflict" });
    await expect(db.applyDecision(reviewId, 1, { type: "clear", itemId: "docs" })).rejects.toMatchObject({ code: "invalid-revision" });

    db = await reopen();
    const current = await db.getReview(reviewId);
    expect(current).toMatchObject({ request: revision, decisions: {
      revision: 2, snapshot: receipt.snapshot, decisions: [previous?.decisions.decisions[0]], open: ["fixtures", "scripts"],
    } });
    expect((await db.getReview(reviewId, 1))?.decisions).toEqual(previous?.decisions);
    expect(await db.listEvents(reviewId, previous!.cursor)).toMatchObject([
      { revision: 2, kind: "cleared", itemId: "fixtures" }, { revision: 2, kind: "cleared", itemId: "changelog" },
    ]);
    await expect(db.setProgress(reviewId, 2, "docs", oldDecision.cursor, "applied"))
      .rejects.toMatchObject({ code: "stale-decision" });
    expect((await db.getReview(reviewId))?.progress).toEqual([]);
    await db.setProgress(reviewId, 2, "docs", current!.cursor, "working");
    expect((await db.getReview(reviewId))?.progress).toEqual([{ itemId: "docs", status: "working", note: null }]);
  });

  it("keeps progress and replies, rejects outdated progress, and preserves prior events", async () => {
    let db = await publishReview();
    await db.applyDecision(reviewId, 1, decide("docs"));
    const decision = (await db.getReview(reviewId))!;
    await db.setProgress(reviewId, 1, "docs", decision.cursor, "working", "Writing the release notes.");
    await db.applyDecision(reviewId, 1, { ...decide("docs"), type: "change" });
    await expect(db.setProgress(reviewId, 1, "docs", decision.cursor, "applied"))
      .rejects.toMatchObject({ code: "stale-decision" });
    expect((await db.getReview(reviewId))?.progress).toEqual([]);

    await db.applyDecision(reviewId, 1, { type: "submit", submittedAt: time });
    const submitted = (await db.getReview(reviewId))!;
    await db.setProgress(reviewId, 1, "docs", submitted.cursor, "working");
    const note = "Notes are ready. 📄";
    const text = "The final notes are in the branch. ✅";
    await db.setProgress(reviewId, 1, "docs", submitted.cursor, "applied", note);
    const reply = await db.reply(reviewId, 1, "docs", text);
    expect(reply.text).toBe(text);

    db = await reopen();
    expect(await db.getReview(reviewId)).toMatchObject({
      progress: [{ itemId: "docs", status: "applied", note }], replies: [reply],
    });
    expect(await db.listEvents(reviewId, decision.cursor)).toMatchObject([
      { kind: "progress", status: "working", note: "Writing the release notes." }, { kind: "changed" },
      { kind: "submitted" }, { kind: "progress", status: "working", note: null },
      { kind: "progress", status: "applied" }, { kind: "reply", ...reply },
    ]);
  });

  it("serializes overlapping decisions and keeps reducer rejections out of the log", async () => {
    const db = await publishReview();
    const results = await Promise.all([
      db.applyDecision(reviewId, 1, decide("docs")),
      db.applyDecision(reviewId, 1, decide("fixtures")),
      db.applyDecision(reviewId, 1, decide("docs")),
    ]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(2);
    expect(results.filter(({ ok }) => !ok)).toEqual([{ ok: false, reason: "already-decided" }]);
    expect((await db.getReview(reviewId))?.decisions.open).toEqual(["changelog"]);
    expect(await db.listEvents(reviewId)).toHaveLength(2);
  });

  it("returns the latest committed review cursor for each decision operation", async () => {
    const db = await publishReview();
    const other = "separate-review";
    await db.publish({ ...request(), reviewId: other });
    const steps: { operation: StoredDecisionOperation; kinds: string[] }[] = [
      { operation: decide("docs"), kinds: ["decided"] },
      {
        operation: { ...decide("docs"), type: "change", actionId: later.id, comment: "Defer the docs." },
        kinds: ["changed"],
      },
      { operation: { type: "clear", itemId: "docs" }, kinds: ["cleared"] },
      { operation: { type: "accept-rest", decidedAt: time }, kinds: ["decided", "decided", "decided"] },
      { operation: { type: "submit", submittedAt: time }, kinds: ["submitted"] },
      { operation: { type: "reopen" }, kinds: ["reopened"] },
    ];
    let cursor = 0;
    for (const { operation, kinds } of steps) {
      const result = await db.applyDecision(reviewId, 1, operation);
      const snapshot = await db.getReview(reviewId);
      const events = await db.listEvents(reviewId, cursor);
      expect(events.map(({ kind }) => kind)).toEqual(kinds);
      cursor = events.at(-1)!.sequence;
      expect(snapshot?.cursor).toBe(cursor);
      expect(result).toMatchObject({ ok: true, decisions: snapshot?.decisions, cursor });
    }

    const interleaved = await db.applyDecision(other, 1, decide("docs"));
    expect(interleaved).toMatchObject({ ok: true, cursor: expect.any(Number) });
    if (!interleaved.ok) throw new Error(interleaved.reason);
    expect(interleaved.cursor).toBeGreaterThan(cursor);

    const noOp = await db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time });
    expect(await db.listEvents(reviewId, cursor)).toEqual([]);
    expect(noOp).toMatchObject({ ok: true, cursor });
    expect((await db.getReview(reviewId))?.cursor).toBe(cursor);
  });

  it("pairs queued decision answers with their own committed events", async () => {
    const db = await publishReview();
    const [older, newer] = await Promise.all([
      db.applyDecision(reviewId, 1, decide("docs")),
      db.applyDecision(reviewId, 1, {
        ...decide("docs"), type: "change", actionId: later.id, comment: "Defer the docs.",
      }),
    ]);
    const events = await db.listEvents(reviewId);
    expect(events).toMatchObject([
      { kind: "decided", decision: { actionId: accept.id } },
      { kind: "changed", decision: { actionId: later.id } },
    ]);
    const [first, second] = events;
    if (first?.kind !== "decided" || second?.kind !== "changed") throw new Error("Expected decision events");
    expect(second.sequence).toBeGreaterThan(first.sequence);
    expect(older).toMatchObject({ ok: true, cursor: first.sequence, decisions: { decisions: [first.decision] } });
    expect(newer).toMatchObject({ ok: true, cursor: second.sequence, decisions: { decisions: [second.decision] } });
    expect(await db.getReview(reviewId)).toMatchObject({
      cursor: second.sequence, decisions: { decisions: [second.decision] },
    });
  });

  it("keeps the last committed cursor and decisions when a bulk write aborts", async () => {
    const db = await publishReview();
    await db.applyDecision(reviewId, 1, decide("docs"));
    const before = await db.getReview(reviewId);
    const beforeEvents = await db.listEvents(reviewId);

    const fault = new Database(db.databasePath);
    try {
      fault.exec(`CREATE TRIGGER fail_changelog_event BEFORE INSERT ON events
        WHEN NEW.kind = 'decided' AND NEW.item_id = 'changelog'
        BEGIN SELECT RAISE(ABORT, 'test bulk write failure'); END`);
      await expect(db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time }))
        .rejects.toThrow("test bulk write failure");
    } finally {
      fault.close();
    }
    expect(await db.getReview(reviewId)).toEqual(before);
    expect(await db.listEvents(reviewId)).toEqual(beforeEvents);
  });

  it("rejects malformed Unicode at SQLite text boundaries without recording writes", async () => {
    const db = await publishReview();
    const input = request();
    const malformed = "broken\uD800";
    for (const invalid of [
      { ...input, reviewId: malformed },
      { ...input, revision: 2, title: malformed },
      { ...input, revision: 2, items: [item(malformed)] },
    ]) {
      await expect(db.publish(invalid)).rejects.toMatchObject({ code: "invalid-input" });
    }
    await expect(db.requestRefresh(malformed, 1)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(db.applyDecision(reviewId, 1, decide(malformed))).rejects.toMatchObject({ code: "invalid-input" });
    await db.applyDecision(reviewId, 1, decide("docs"));
    const { cursor } = (await db.getReview(reviewId))!;
    await expect(db.setProgress(reviewId, 1, "docs", cursor, "working", malformed))
      .rejects.toMatchObject({ code: "invalid-input" });
    await expect(db.reply(reviewId, 1, "docs", malformed)).rejects.toMatchObject({ code: "invalid-input" });
    expect(await db.listReviews()).toMatchObject([{ reviewId, revision: 1, title: input.title }]);
    expect(await db.getReview(reviewId)).toMatchObject({ progress: [], replies: [] });
    expect(await db.listEvents(reviewId, cursor)).toEqual([]);
  });

  it("sorts reviews by instant and returns the original timestamp", async () => {
    const db = await reopen();
    const chronological = [
      { reviewId: "newest", createdAt: "2026-04-01T08:30:01-01:00" },
      { reviewId: "fraction-z", createdAt: "2026-04-01T09:30:00.0002Z" },
      { reviewId: "fraction-a", createdAt: "2026-04-01T09:30:00.0001Z" },
      { reviewId: "equal-a", createdAt: "2026-04-01T11:30:00.000+02:00" },
      { reviewId: "equal-z", createdAt: "2026-04-01T09:30:00Z" },
    ];
    for (const entry of [...chronological].reverse()) await db.publish({ ...request(), ...entry });
    expect(await db.listReviews()).toMatchObject(chronological);
  });

  it("counts the decision items of the current revision in the list", async () => {
    const db = await reopen();
    const report: ReviewRequestItem = { id: "week", type: "report", title: "The week", summary: "A synthetic report.", report: { source: "sample", icon: "pulse", blocks: [] } };
    await db.publish({ ...request(1, [report]), reviewId: "report-only", groups: [] });
    await db.publish({ ...request(1, [report, item("docs"), item("fixtures")]), reviewId: "mixed" });
    await db.publish(request());
    const counts = Object.fromEntries((await db.listReviews()).map(({ reviewId: id, decisionItems }) => [id, decisionItems]));
    expect(counts).toEqual({ "report-only": 0, mixed: 2, [reviewId]: 3 });
    await db.publish(request(2, [item("docs")]));
    expect((await db.listReviews("open")).find(({ reviewId: id }) => id === reviewId)).toMatchObject({ revision: 2, decisionItems: 1 });
  });

  it("fills in the decision count of a library created before the column existed", async () => {
    const db = await reopen();
    const report: ReviewRequestItem = { id: "week", type: "report", title: "The week", summary: "A synthetic report.", report: { source: "sample", icon: "pulse", blocks: [] } };
    await db.publish({ ...request(1, [report]), reviewId: "report-only", groups: [] });
    await db.publish(request());
    await store?.close();
    store = undefined;
    // Make the library look like one written before the column existed.
    const legacy = new Database(join(await realpath(home), "reviews.sqlite"));
    try {
      legacy.exec("ALTER TABLE reviews DROP COLUMN decision_items_revision; ALTER TABLE reviews DROP COLUMN decision_items");
    } finally {
      legacy.close();
    }
    const reopened = await reopen();
    const counts = Object.fromEntries((await reopened.listReviews()).map(({ reviewId: id, decisionItems }) => [id, decisionItems]));
    expect(counts).toEqual({ "report-only": 0, [reviewId]: 3 });
  });

  it("recounts a review whose revision moved on without the count, as an older daemon leaves it", async () => {
    const db = await reopen();
    await db.publish(request());
    await db.publish(request(2, [item("docs")]));
    await store?.close();
    store = undefined;
    const older = new Database(join(await realpath(home), "reviews.sqlite"));
    try {
      older.exec("UPDATE reviews SET decision_items = 3, decision_items_revision = 1");
    } finally {
      older.close();
    }
    expect(await (await reopen()).listReviews()).toMatchObject([{ reviewId, revision: 2, decisionItems: 1 }]);
  });

  it("rejects malformed publications and writes scoped to unknown items or revisions", async () => {
    const db = await reopen();
    await expect(db.publish({ ...request(), revision: 0 })).rejects.toMatchObject({ code: "invalid-input" });
    expect(await db.getReview(reviewId)).toBeNull();
    await db.publish(request(3));
    await expect(db.publish(request(2))).rejects.toMatchObject({ code: "invalid-revision" });
    await expect(db.reply(reviewId, 3, "missing-item", "This should not be recorded.")).rejects.toMatchObject({ code: "unknown-item" });
    await expect(db.listEvents(reviewId, -1)).rejects.toMatchObject({ code: "invalid-input" });
    expect(await db.listEvents(reviewId)).toEqual([]);
    await expect(access(join(home, "diffpanel.sqlite3"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks a confirmed plan or decision set in the write transaction and writes nothing when it refuses", async () => {
    const db = await publishReview();
    await db.applyDecision(reviewId, 1, decide("docs"));
    await db.applyDecision(reviewId, 1, decide("fixtures"));
    const confirmed = (await db.getReview(reviewId))!.decisions.decisions
      .map(({ itemId, actionId, decidedAt }) => ({ itemId, actionId, decidedAt }));
    await db.applyDecision(reviewId, 1, { type: "clear", itemId: "fixtures" });
    const before = await db.getReview(reviewId);

    const refusals: [StoredDecisionOperation, string][] = [
      [{ type: "accept-rest", decidedAt: time, confirmedItemIds: ["changelog"] }, "plan-changed"],
      [{ type: "accept-rest", decidedAt: time, confirmedItemIds: ["fixtures"] }, "plan-changed"],
      [{ type: "submit", submittedAt: time, confirmedDecisions: confirmed }, "decisions-changed"],
      [{ type: "recheck", confirmedDecisions: confirmed, freshness: { stale: ["docs"], current: [] } }, "decisions-changed"],
    ];
    for (const [operation, reason] of refusals) {
      expect(await db.applyDecision(reviewId, 1, operation)).toEqual({ ok: false, reason });
      expect(await db.getReview(reviewId)).toEqual(before);
    }

    await db.applyDecision(reviewId, 1, { type: "clear", itemId: "docs" });
    expect(await db.applyDecision(reviewId, 1, { type: "submit", submittedAt: time, confirmedDecisions: [confirmed[0]!] }))
      .toEqual({ ok: false, reason: "no-decisions" });
    expect((await db.getReview(reviewId))?.decisions.state).toBe("open");

    const open = ["docs", "fixtures", "changelog"];
    const accepted = await db.applyDecision(reviewId, 1, { type: "accept-rest", decidedAt: time, confirmedItemIds: open });
    expect(accepted).toMatchObject({ ok: true });
    expect((await db.getReview(reviewId))?.decisions.open).toEqual([]);
  });

  function requestWithScreenshots(shots: Array<{ id: string; before: string | null; after: string | null }>, revision = 1): ReviewRequest {
    const decision = item("docs") as ReviewDecisionItem;
    return request(revision, [{
      ...decision,
      evidence: [{
        type: "screenshots" as const,
        id: "ui-diff",
        title: "Before and after",
        for: { items: ["hunk-1"] },
        shots: shots.map(({ id, before, after }) => ({
          id,
          label: `Shot ${id}`,
          viewport: { width: 1280, height: 800 },
          before,
          after,
        })),
      }],
    }]);
  }

  it("refuses to publish when one or more screenshot refs are missing, naming every JSON path", async () => {
    const db = await reopen();
    const missingA = `sha256:${"a".repeat(64)}`;
    const missingB = `sha256:${"b".repeat(64)}`;

    const single = await db.publish(requestWithScreenshots([{ id: "one", before: missingA, after: null }])).catch((error: unknown) => error);
    expect(single).toBeInstanceOf(ReviewStoreError);
    expect(single).toMatchObject({
      code: "asset_missing",
      paths: ["$.items[0].evidence[0].shots[0].before"],
    });
    expect(await db.getReview(reviewId)).toBeNull();
    // Refusing a publish with no assets library leaves assets.sqlite uncreated.
    await expect(access(join(home, "assets.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });

    const assets = await AssetStore.open(home);
    let storedRef: string;
    try {
      storedRef = (await assets.addBytes(TINY_PNGS[0]!)).asset.ref;
    } finally {
      assets.close();
    }

    const both = await db.publish(requestWithScreenshots([
      { id: "first", before: storedRef, after: missingA },
      { id: "second", before: missingB, after: storedRef },
    ])).catch((error: unknown) => error);
    expect(both).toBeInstanceOf(ReviewStoreError);
    expect(both).toMatchObject({
      code: "asset_missing",
      paths: [
        "$.items[0].evidence[0].shots[0].after",
        "$.items[0].evidence[0].shots[1].before",
      ],
    });
    expect(await db.getReview(reviewId)).toBeNull();
  });

  it("publishes when every screenshot ref is in the library, and never rechecks on reads", async () => {
    const db = await reopen();
    const assets = await AssetStore.open(home);
    let beforeRef: string;
    let afterRef: string;
    try {
      beforeRef = (await assets.addBytes(TINY_PNGS[1]!)).asset.ref;
      afterRef = (await assets.addBytes(TINY_PNGS[2]!)).asset.ref;
    } finally {
      assets.close();
    }

    const published = await db.publish(requestWithScreenshots([{ id: "desktop", before: beforeRef, after: afterRef }]));
    expect(published).toMatchObject({ reviewId, revision: 1 });

    // Even if an image is later removed from the asset store, reads still succeed.
    const cleanup = await AssetStore.open(home);
    try {
      await cleanup.remove(beforeRef);
    } finally {
      cleanup.close();
    }
    expect((await db.getReview(reviewId))?.request.reviewId).toBe(reviewId);
    expect(await db.listReviews()).toHaveLength(1);

    // A retry of the stored revision gets its receipt back; only a new revision checks the library again.
    const shots = [{ id: "desktop", before: beforeRef, after: afterRef }];
    await expect(db.publish(requestWithScreenshots(shots))).resolves.toEqual(published);
    await expect(db.publish(requestWithScreenshots(shots, 2))).rejects.toMatchObject({
      code: "asset_missing", paths: ["$.items[0].evidence[0].shots[0].before"],
    });
  });

  it("answers a revision that is not newer, or a submitted review, with its own error before checking the library", async () => {
    const db = await reopen();
    await db.publish(request(2));
    const missing = [{ id: "one", before: `sha256:${"d".repeat(64)}`, after: null }];
    await expect(db.publish(requestWithScreenshots(missing, 1))).rejects.toMatchObject({ code: "invalid-revision" });
    await db.applyDecision(reviewId, 2, { type: "accept-rest", decidedAt: time });
    await db.applyDecision(reviewId, 2, { type: "submit", submittedAt: time });
    await expect(db.publish(requestWithScreenshots(missing, 3))).rejects.toMatchObject({ code: "review-submitted" });
  });

  it("names a ref as missing when its image folder has been replaced by a file", async () => {
    const db = await reopen();
    const assets = await AssetStore.open(home);
    let ref: string;
    try {
      ref = (await assets.addBytes(TINY_PNGS[0]!)).asset.ref;
      const folder = dirname(assets.pathOf(ref));
      await rm(folder, { recursive: true });
      await writeFile(folder, "");
    } finally {
      assets.close();
    }
    await expect(db.publish(requestWithScreenshots([{ id: "one", before: ref, after: null }]))).rejects.toMatchObject({
      code: "asset_missing", paths: ["$.items[0].evidence[0].shots[0].before"],
    });
  });
});
