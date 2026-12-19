import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewStore } from "./index.js";

const fixture = new URL("../../../examples/reports/monday-bundle.json", import.meta.url);
const request = JSON.parse(await readFile(fixture, "utf8")) as ReviewRequest;
const { reviewId, revision } = request;
const at = "2026-01-05T09:00:00Z";
const later = "2026-01-05T09:30:00Z";
const itemId = "weekly-pulse";
const line = "nightly-partial";
const ask = { type: "ask-decision", itemId, line, at, comment: "Compare retry and alert options." } as const;
const read = { type: "read-report", itemId, at } as const;
let home: string;
let store: ReviewStore;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-report-receipts-"));
  vi.stubEnv("DIFFPANEL_HOME", home);
  store = await ReviewStore.open();
  await store.publish(request);
});

afterEach(async () => {
  try {
    await store?.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

async function restart() {
  await store.close();
  store = await ReviewStore.open();
}

function adjustFixtureDatabase(sql: string) {
  const fixtureDb = new Database(store.databasePath);
  try {
    fixtureDb.exec(sql);
  } finally {
    fixtureDb.close();
  }
}

it("persists receipts and ordered events across restarts, with one first-read event", async () => {
  const reads = await Promise.all([
    store.applyDecision(reviewId, revision, read),
    store.applyDecision(reviewId, revision, { ...read, at: later }),
  ]);
  expect(reads.every(({ ok }) => ok)).toBe(true);
  expect(await store.applyDecision(reviewId, revision, { type: "acknowledge-report", itemId, at })).toMatchObject({ ok: true });
  expect(await store.applyDecision(reviewId, revision, ask)).toMatchObject({ ok: true });
  const rejected = { ...ask, line: "unknown" };
  expect(await store.applyDecision(reviewId, revision, rejected)).toEqual({ ok: false, reason: "unknown-attention-line" });

  await restart();
  const firstRead = (await store.getReview(reviewId))?.decisions.reports?.[0];
  const decisionAsked = [{ line, at, comment: ask.comment, text: "The nightly build stopped early on two nights" }];
  expect(firstRead).toEqual({ itemId, readAt: at, acknowledgedAt: at, decisionAsked });
  expect(await store.applyDecision(reviewId, revision, { type: "unacknowledge-report", itemId })).toMatchObject({ ok: true });
  expect(await store.applyDecision(reviewId, revision, { type: "withdraw-decision-ask", itemId, line })).toMatchObject({ ok: true });

  await restart();
  const events = await store.listEvents(reviewId);
  expect(events).toHaveLength(5);
  expect(events).toMatchObject([
    { kind: "report_read", itemId, at },
    { kind: "report_acknowledged", itemId, at },
    { kind: "decision_asked", itemId, ...decisionAsked[0] },
    { kind: "report_unacknowledged", itemId },
    { kind: "decision_ask_withdrawn", itemId, line },
  ]);
  const stored = await store.getReview(reviewId);
  expect(stored?.decisions.reports?.[0]).toEqual({ itemId, readAt: at, decisionAsked: [] });
  expect(stored?.cursor).toBe(events.at(-1)?.sequence);
});

it("rolls back the receipt when the event insert fails after the receipt update", async () => {
  await store.applyDecision(reviewId, revision, read);
  const before = await store.getReview(reviewId);
  adjustFixtureDatabase(`CREATE TRIGGER reject_ask BEFORE INSERT ON events
    WHEN NEW.kind = 'decision_asked'
    BEGIN SELECT RAISE(ABORT, 'test event failure'); END`);
  await expect(store.applyDecision(reviewId, revision, ask)).rejects.toThrow("test event failure");

  await restart();
  expect(await store.getReview(reviewId)).toEqual(before);
  expect(await store.listEvents(reviewId, before!.cursor)).toEqual([]);
  adjustFixtureDatabase("DROP TRIGGER reject_ask");
  expect(await store.applyDecision(reviewId, revision, ask)).toMatchObject({ ok: true });
  expect(await store.listEvents(reviewId, before!.cursor)).toMatchObject([{ kind: "decision_asked", itemId, line }]);
});

it("opens revisions published before receipt records existed", async () => {
  adjustFixtureDatabase("UPDATE decisions SET decisions_json = json_remove(decisions_json, '$.reports')");
  await restart();
  const stored = await store.getReview(reviewId);
  expect(stored?.decisions.reports).toEqual(
    request.items.filter((item) => item.type === "report").map(({ id }) => ({ itemId: id, decisionAsked: [] })),
  );
  expect(await store.applyDecision(reviewId, revision, read)).toMatchObject({ ok: true });
  await restart();
  expect((await store.getReview(reviewId))?.decisions.reports?.[0]).toEqual({ itemId, readAt: at, decisionAsked: [] });
});
