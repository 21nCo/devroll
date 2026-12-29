import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { DownloadPairs } from "./download-pairs.js";
import type { BuiltExport } from "./export.js";
import { decisionId, mondayBundle, otherReport, renderer, reportId } from "./fixture.js";

const FIRST = "2026-12-20T09:21:00.000Z";
const LATER = "2026-12-20T09:25:00.000Z";
const LONG_ID = "r".repeat(20_000);

let home: string;
let request: ReviewRequest;
let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
let time: string;
let builds: number;
/** What a build waits for before it renders. */
let gate: () => Promise<void>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-download-pairs-"));
  const bundle = await mondayBundle();
  const report = bundle.items.find((item) => item.id === otherReport)!;
  request = { ...bundle, items: [...bundle.items, { ...report, id: LONG_ID }] };
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
  time = FIRST;
  builds = 0;
  gate = async () => {};
  daemon = await startReviewDaemon({
    home, port: 0, now: () => new Date(time),
    renderer: async () => {
      builds += 1;
      await gate();
      return renderer();
    },
  });
});

afterEach(async () => {
  try {
    await daemon.close();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const call = (action: string, init: RequestInit = {}) => fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/${action}`, {
  ...init, headers: { ...init.headers, authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
});
const download = (query: string) => call(`export?revision=1&${query}`);

async function html(query: string): Promise<string> {
  const response = await download(`format=html&${query}`);
  expect(response.status).toBe(200);
  return /Exported <time datetime="([^"]+)"/.exec(await response.text())![1]!;
}

async function json(query: string): Promise<{ exportedAt: string; decided: number; source: Record<string, unknown> }> {
  const response = await download(`format=json&${query}`);
  expect(response.status).toBe(200);
  const source = await response.json() as { exportedAt: string; decisions: { decisions: unknown[] } };
  return { exportedAt: source.exportedAt, decided: source.decisions.decisions?.length, source };
}

/** Decides an item and moves the clock, as between two clicks. */
async function changeReview(to = LATER): Promise<void> {
  const item = request.items.filter(isDecisionItem)[0]!;
  const response = await call("decide", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: 1, itemId: item.id, actionId: item.actions[0]!.id }),
  });
  expect(response.status).toBe(200);
  time = to;
}

/** Handles a failure from the start, so one that comes while the test waits for something else is still the test's own. */
function early<T>(work: Promise<T>): Promise<T> {
  work.catch(() => {});
  return work;
}

async function refusal(query: string): Promise<{ status: number; code: string }> {
  const response = await call(`export?${query}`);
  return { status: response.status, code: (await response.json() as { error: { code: string } }).error.code };
}

describe("the two downloads of one pair", () => {
  it("carry the first time stamp and the first decisions, also when both change in between", async () => {
    expect(await html("pair=sheet-1")).toBe(FIRST);
    await changeReview();
    expect(await json("pair=sheet-1")).toMatchObject({ exportedAt: FIRST, decided: 0 });
    expect(builds).toBe(1);
  });

  it("carry the first decisions in the HTML too, when the JSON came first", async () => {
    const page = async (pair: string) => (await download(`format=html&pair=${pair}`)).text();
    const before = await page("sheet-1");
    expect(await json("pair=sheet-2")).toMatchObject({ exportedAt: FIRST, decided: 0 });
    // The clock stays, so only the decision can tell the pages apart.
    await changeReview(FIRST);
    expect(await page("sheet-2")).toBe(before);
    expect(await page("sheet-3")).not.toBe(before);
  });

  it("are a new export each without a pair ID, and with another pair ID", async () => {
    expect(await html("")).toBe(FIRST);
    expect(await html("pair=sheet-1")).toBe(FIRST);
    await changeReview();
    expect(await json("")).toMatchObject({ exportedAt: LATER, decided: 1 });
    expect(await json("pair=sheet-2")).toMatchObject({ exportedAt: LATER, decided: 1 });
    expect(builds).toBe(4);
  });

  it("are a new export after 10 minutes, and not before", async () => {
    await html("pair=sheet-1");
    await changeReview("2026-12-20T09:30:59.999Z");
    expect(await json("pair=sheet-1")).toMatchObject({ exportedAt: FIRST, decided: 0 });
    time = "2026-12-20T09:31:00.000Z";
    expect(await json("pair=sheet-1")).toMatchObject({ exportedAt: time, decided: 1 });
  });

  it("belong to one scope: a report and the whole review are not mixed", async () => {
    await html("pair=sheet-1");
    expect((await json(`pair=sheet-1&report=${reportId}`)).source).toMatchObject({ scope: { kind: "report", itemId: reportId } });
    expect((await json("pair=sheet-1")).source).toMatchObject({ scope: { kind: "review" } });
    expect(builds).toBe(2);
  });

  it("share one build when they are asked for at the same time", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    gate = () => held;
    const asked = vi.spyOn(DownloadPairs.prototype, "get");
    const both = early(Promise.all([html("pair=sheet-1"), json("pair=sheet-1")]));
    try {
      // Both requests are at the pair before the first build may finish.
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2), 5_000);
    } finally {
      asked.mockRestore();
      release();
    }
    const [page, source] = await both;
    expect([page, source.exportedAt]).toEqual([FIRST, FIRST]);
    expect(builds).toBe(1);
  });

  it("keeps 4 pairs and lets the oldest go", async () => {
    for (const pair of [1, 2, 3, 4]) await html(`pair=sheet-${pair}`);
    time = LATER;
    expect((await json("pair=sheet-1")).exportedAt).toBe(FIRST);
    expect(await html("pair=sheet-5")).toBe(LATER);
    expect((await json("pair=sheet-2")).exportedAt).toBe(FIRST);
    expect((await json("pair=sheet-1")).exportedAt).toBe(LATER);
  });

  it("share one build also when 4 other pairs finish while it runs", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    gate = () => held;
    const page = early(html("pair=sheet-1"));
    try {
      await vi.waitFor(() => expect(builds).toBe(1), 5_000);
      gate = async () => {};
      for (const pair of [2, 3, 4, 5]) await html(`pair=sheet-${pair}`);
      const asked = vi.spyOn(DownloadPairs.prototype, "get");
      const source = early(json("pair=sheet-1"));
      try {
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1), 5_000);
      } finally {
        asked.mockRestore();
      }
      release();
      expect((await source).exportedAt).toBe(await page);
    } finally {
      release();
      await page.catch(() => {});
    }
    expect(builds).toBe(5);
    // It finished last, so it is the newest of the four that stay.
    await json("pair=sheet-1");
    expect(builds).toBe(5);
    await json("pair=sheet-2");
    expect(builds).toBe(6);
  });

  it("share one build that runs longer than 10 minutes, and the 10 minutes start when it is done", async () => {
    vi.useFakeTimers({ now: new Date(FIRST) });
    try {
      const pairs = new DownloadPairs();
      const finish: Array<(built: BuiltExport) => void> = [];
      const ask = () => pairs.get("sheet-1", { reviewId: "synthetic-review", revision: 1 }, () => new Date(),
        () => new Promise<BuiltExport>((resolve) => { finish.push(resolve); }));
      const page = ask();
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      const source = ask();
      expect(finish).toHaveLength(1);
      const built = {} as BuiltExport;
      finish[0]!(built);
      expect(await page).toBe(built);
      expect(await source).toBe(built);
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(await ask()).toBe(built);
      await vi.advanceTimersByTimeAsync(1);
      void ask();
      expect(finish).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops only after both previews leave and waits for the abandoned read before starting another", async () => {
    const pairs = new DownloadPairs<number>();
    const first = new AbortController();
    const second = new AbortController();
    let finishUnit!: () => void;
    const unit = new Promise<void>((resolve) => { finishUnit = resolve; });
    const read = vi.fn(async (signal: AbortSignal) => {
      await unit;
      signal.throwIfAborted();
      return 42;
    });
    const ask = (signal?: AbortSignal) => pairs.get("sheet-1", { reviewId: "synthetic-review", revision: 1 },
      () => new Date(FIRST), read, undefined, false, signal);
    const ended = Promise.allSettled([ask(first.signal), ask(second.signal)]);
    const shared = read.mock.calls[0]![0];
    first.abort();
    expect(shared.aborted).toBe(false);
    second.abort();
    expect(shared.aborted).toBe(true);
    const fresh = ask();
    expect(read).toHaveBeenCalledTimes(1);
    finishUnit();
    expect(await ended).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(await fresh).toBe(42);
    expect(await ask()).toBe(42);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("belong to the latest revision when the address names none", async () => {
    const latest = async (query: string) => {
      const response = await call(`export?format=json&${query}`);
      expect(response.status).toBe(200);
      return (await response.json() as { request: { revision: number } }).request.revision;
    };
    expect(await latest("pair=sheet-1")).toBe(1);
    expect(await latest("pair=sheet-1&revision=1")).toBe(1);
    expect(builds).toBe(1);
    const published = await fetch(`${daemon.url}/api/reviews`, {
      method: "POST", headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...request, revision: 2 }), signal: AbortSignal.timeout(8_000),
    });
    expect(published.status).toBe(200);
    expect(await latest("pair=sheet-1")).toBe(2);
    expect(await latest("pair=sheet-1&revision=1")).toBe(1);
    expect(builds).toBe(2);
    const unknown = await fetch(`${daemon.url}/api/reviews/no-such-review/export?format=json&pair=sheet-1`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
    });
    expect(unknown.status).toBe(404);
  });

  it("does not keep a build that failed", async () => {
    gate = async () => { throw new Error("Synthetic render failure"); };
    expect((await download("format=html&pair=sheet-1")).status).toBe(500);
    gate = async () => {};
    expect(await html("pair=sheet-1")).toBe(FIRST);
  });

  it("does not keep a build whose completion failed, and leaves no rejection unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const pairs = new DownloadPairs();
      const built = {} as BuiltExport;
      const build = vi.fn(async () => built);
      const ask = (now: () => Date) => pairs.get("sheet-1", { reviewId: "synthetic-review", revision: 1 }, now, build);
      expect(await ask(() => { throw new Error("Synthetic clock failure"); })).toBe(built);
      // Node reports an unhandled rejection before the next turn of the event loop.
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(unhandled).not.toHaveBeenCalled();
      expect(await ask(() => new Date(FIRST))).toBe(built);
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("refuses a pair ID that is not 1 to 64 letters, digits or hyphens", async () => {
    for (const pair of ["", "a".repeat(65), "a_b", "a%2Fb", "%C3%A9", "a%0A"]) {
      expect(await refusal(`format=html&revision=1&pair=${pair}`)).toEqual({ status: 400, code: "invalid_request" });
    }
    expect(builds).toBe(0);
    expect(await html(`pair=${"a".repeat(64)}`)).toBe(FIRST);
  });

  it("accepts bounded attempt IDs only for a paired page or its download form", async () => {
    for (const query of [
      "format=html&attempt=valid",
      "format=html&pair=sheet&attempt=",
      `format=html&pair=sheet&attempt=${"a".repeat(65)}`,
      "format=html&pair=sheet&attempt=a%2Fb",
      "format=json&pair=sheet&attempt=valid",
      "format=form&pair=sheet&attempt=valid",
    ]) {
      expect(await refusal(`revision=1&${query}`)).toEqual({ status: 400, code: "invalid_request" });
    }
    expect(builds).toBe(0);
    expect(await html(`pair=sheet&attempt=${"a".repeat(64)}`)).toBe(FIRST);
  });
});

describe("a report named by its place in the revision", () => {
  const place = (id: string) => request.items.findIndex((item) => item.id === id);

  it("downloads both files of a report whose ID is too long for an address", async () => {
    expect(await html(`item=${place(LONG_ID)}&pair=sheet-1`)).toBe(FIRST);
    const { source } = await json(`item=${place(LONG_ID)}&pair=sheet-1`);
    expect(source).toMatchObject({ exportedAt: FIRST, scope: { kind: "report", itemId: LONG_ID } });
    expect(builds).toBe(1);
  });

  it("counts places from 0", async () => {
    expect((await json(`item=${place(reportId)}`)).source).toMatchObject({ scope: { itemId: reportId } });
    expect((await json("item=0")).source).toMatchObject({ scope: { itemId: request.items[0]!.id } });
  });

  it("refuses a wrong place, a decision, and a place without a revision", async () => {
    expect(await refusal(`format=html&revision=1&item=${request.items.length}`)).toEqual({ status: 404, code: "unknown_item" });
    expect(await refusal(`format=html&revision=1&item=${place(decisionId(request))}`)).toEqual({ status: 400, code: "not_a_report" });
    expect(await refusal(`format=html&item=${place(reportId)}`)).toEqual({ status: 400, code: "invalid_request" });
    expect(await refusal("format=html&revision=1&item=-1")).toEqual({ status: 400, code: "invalid_request" });
    expect(await refusal(`format=html&revision=1&item=${place(reportId)}&report=${reportId}`)).toEqual({ status: 400, code: "invalid_request" });
    expect(await refusal(`format=html&revision=7&item=${place(reportId)}`)).toEqual({ status: 404, code: "review_not_found" });
  });
});
