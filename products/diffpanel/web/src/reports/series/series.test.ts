import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewClient, ReviewSummary, SeriesClient, SeriesList, StoredReview } from "../../lib/api";
import { reviewPath } from "../../lib/route";
import { groupReviews } from "../../lib/sidebar";
import ReviewSidebar from "../../shell/ReviewSidebar.svelte";
import Shell from "../../shell/Shell.svelte";
import { earlierInstances, formatInstanceDate, SERIES_PREVIEW } from "./model";

// Synthetic reviews only: the repository is public.
const series = { id: "daily-status", title: "Daily status" };

function statusReview(date: string | undefined, { inSeries = true, reviewId = `status-${date}` } = {}): ReviewRequest {
  return {
    schema: "diffpanel.review/1", reviewId, revision: 1, title: `Status ${date}`, ask: "Read the status.",
    requestedBy: { agent: "Example agent" }, createdAt: "2026-01-10T06:00:00Z", groups: [],
    items: [{
      id: "status", type: "report", title: `Status of ${date}`, summary: "Ran.",
      report: {
        source: "Example routine", blocks: [{ type: "text", text: `The status of ${date}.` }],
        ...(inSeries && { series, ...(date && { instanceDate: date }) }),
      },
    }],
  };
}

function stored(request: ReviewRequest): StoredReview {
  return { request, decisions: createReviewDecisions(request, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
}

function summaryOf(request: ReviewRequest): ReviewSummary {
  const report = request.items[0]?.type === "report" ? request.items[0].report : undefined;
  return {
    ...(report?.series && { series: report.series, instanceDate: report.instanceDate }),
    reviewId: request.reviewId, title: request.title, revision: 1, createdAt: request.createdAt, state: "open",
    submittedAt: null, decisionItems: 0, url: reviewPath(request.reviewId), apiUrl: `/api/reviews/${request.reviewId}`,
  };
}

function open(reviews: ReviewRequest[], shown: ReviewRequest, getSeries?: SeriesClient["getSeries"]) {
  history.replaceState(null, "", reviewPath(shown.reviewId));
  const byId = new Map(reviews.map((request) => [request.reviewId, request]));
  const list = (id: string): SeriesList => {
    const instances = reviews.flatMap((request) => request.items.flatMap((item) => {
      const report = item.type === "report" ? item.report : undefined;
      return report?.series?.id === id && report.instanceDate
        ? [{ reviewId: request.reviewId, itemId: item.id, title: item.title, date: report.instanceDate }] : [];
    }));
    // The daemon answers newest first.
    return { id, title: instances.length ? series.title : null, instances: instances.sort((a, b) => b.date.localeCompare(a.date)) };
  };
  const client: ReviewClient & SeriesClient = {
    listReviews: async () => reviews.map(summaryOf),
    getReview: vi.fn(async (reviewId: string) => { const found = byId.get(reviewId); return found ? stored(found) : null; }),
    getSeries: getSeries ?? vi.fn(async (id: string) => list(id)),
    watch: () => () => {},
  };
  render(Shell, { client, now: new Date(2026, 0, 12) });
  return client;
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

const dates = ["2026-01-08", "2026-01-06", "2026-01-07", "2026-01-05"];
const requests = dates.map((date) => statusReview(date));
const listed = () => within(screen.getByRole("list", { name: "Earlier reports" })).getAllByRole("listitem");

describe("earlier instances of a series", () => {
  it("keeps only the earlier dates, newest first, whatever order the daemon sent", () => {
    const list: SeriesList = { id: series.id, title: series.title, instances: ["2026-01-06", "2026-01-08", "2026-01-05", "2026-01-07"].map((date) => ({ reviewId: date, itemId: "status", title: date, date })) };
    expect(earlierInstances(list, "2026-01-07").map(({ date }) => date)).toEqual(["2026-01-06", "2026-01-05"]);
    expect(earlierInstances(list, undefined)).toEqual([]);
  });

  it("formats a date without a time zone moving the day", () => {
    expect(formatInstanceDate("2026-01-05")).toBe("5 Jan 2026");
    expect(formatInstanceDate("not a date")).toBe("not a date");
    expect(formatInstanceDate("2026-13-05")).toBe("2026-13-05");
    // The accepted ISO dates keep their own year and day, however early.
    expect(formatInstanceDate("0000-02-29")).toBe("29 Feb 0");
    expect(formatInstanceDate("0099-12-31")).toBe("31 Dec 99");
  });

  it("shows the series title, the date and the earlier instances newest first", async () => {
    open(requests, requests[0]!);
    expect(await screen.findByTestId("series-title")).toHaveProperty("textContent", "Daily status");
    expect(within(screen.getByTestId("series")).getByText("8 Jan 2026")).toBeTruthy();
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(listed().map((entry) => entry.textContent)).toEqual([
      "7 Jan 2026 Status of 2026-01-07", "6 Jan 2026 Status of 2026-01-06", "5 Jan 2026 Status of 2026-01-05",
    ]);
  });

  it("shows the title and an empty list for the first instance of a series", async () => {
    open(requests, requests[3]!);
    expect(await screen.findByTestId("series-empty")).toBeTruthy();
    expect(screen.getByTestId("series-title").textContent).toBe("Daily status");
    expect(screen.queryByRole("list", { name: "Earlier reports" })).toBeNull();
  });

  it("shows no list, and does not ask for one, for a report without a series", async () => {
    const plain = statusReview("2026-01-09", { inSeries: false });
    const client = open([...requests, plain], plain);
    await screen.findByRole("heading", { name: "Status of 2026-01-09" });
    expect(screen.queryByTestId("series")).toBeNull();
    expect(client.getSeries).not.toHaveBeenCalled();
  });

  it("opens an earlier instance in place, with Back returning to the report it left", async () => {
    open(requests, requests[0]!);
    await screen.findByRole("list", { name: "Earlier reports" });
    await fireEvent.click(within(listed()[1]!).getByRole("link", { name: "Status of 2026-01-06, 6 Jan 2026" }));
    await screen.findByRole("heading", { name: "Status of 2026-01-06" });
    expect(location.pathname).toBe(reviewPath("status-2026-01-06", { itemId: "status" }));
    // The opened instance lists only what is earlier than it.
    await waitFor(() => expect(listed().map((entry) => entry.textContent)).toEqual(["5 Jan 2026 Status of 2026-01-05"]));
    await fireEvent.click(screen.getByRole("button", { name: "Back to Status of 2026-01-08" }));
    await screen.findByRole("heading", { name: "Status of 2026-01-08" });
    // Opening the instance gave the bare review address the report that was on screen.
    expect(location.pathname).toBe(reviewPath("status-2026-01-08", { itemId: "status" }));
    expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  });

  it("offers Back on the opened instance and follows the browser Back too", async () => {
    open(requests, requests[0]!);
    await screen.findByRole("list", { name: "Earlier reports" });
    await fireEvent.click(within(listed()[0]!).getByRole("link"));
    await screen.findByRole("heading", { name: "Status of 2026-01-07" });
    expect(screen.getByRole("button", { name: "Back to Status of 2026-01-08" })).toBeTruthy();
    history.back();
    await screen.findByRole("heading", { name: "Status of 2026-01-08" });
  });

  it("shows only the newest ones first and the rest on request", async () => {
    const many = Array.from({ length: SERIES_PREVIEW + 5 }, (_, index) => statusReview(`2026-02-${String(index + 1).padStart(2, "0")}`));
    const newest = statusReview("2026-03-01");
    open([...many, newest], newest);
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(listed()).toHaveLength(SERIES_PREVIEW);
    await fireEvent.click(screen.getByRole("button", { name: `Show all ${many.length} earlier reports` }));
    expect(listed()).toHaveLength(many.length);
  });

  it("does not ask for a list when the report in a series has no date", async () => {
    const undated = statusReview(undefined, { reviewId: "undated" });
    const client = open([...requests, undated], undated);
    expect(await screen.findByTestId("series-title")).toHaveProperty("textContent", "Daily status");
    expect(client.getSeries).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Earlier reports" })).toBeNull();
  });

  it("keeps the earlier list a list for assistive technology, whatever the styling does to its markers", async () => {
    open(requests, requests[0]!);
    const list = await screen.findByRole("list", { name: "Earlier reports" });
    expect(list.getAttribute("role")).toBe("list");
  });

  it("leaves a modified click to the browser, and names each link with its date", async () => {
    open(requests, requests[0]!);
    await screen.findByRole("list", { name: "Earlier reports" });
    const link = within(listed()[0]!).getByRole("link", { name: "Status of 2026-01-07, 7 Jan 2026" });
    expect(link.getAttribute("href")).toBe(reviewPath("status-2026-01-07", { itemId: "status" }));
    // Runs after the page's own handler (Svelte delegates at the root): records whether the page took the click, then
    // stops the browser's navigation, which jsdom does not implement.
    const taken: boolean[] = [];
    const record = (event: Event) => { taken.push(event.defaultPrevented); event.preventDefault(); };
    document.addEventListener("click", record);
    try {
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) await fireEvent.click(link, modifier);
      await fireEvent.click(link);
    } finally {
      document.removeEventListener("click", record);
    }
    expect(taken).toEqual([false, false, false, false, true]);
  });

  it("lists editions held by two different reviews whose IDs join to the same text", async () => {
    const getSeries = vi.fn<SeriesClient["getSeries"]>().mockResolvedValue({ id: series.id, title: series.title, instances: [
      { reviewId: "a/b", itemId: "c", title: "First", date: "2026-01-06" },
      { reviewId: "a", itemId: "b/c", title: "Second", date: "2026-01-05" },
    ] });
    open(requests, requests[0]!, getSeries);
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(listed().map((entry) => entry.textContent)).toEqual(["6 Jan 2026 First", "5 Jan 2026 Second"]);
  });

  it("does not load the list again when the same series is shown from a reloaded review", async () => {
    const client = open(requests, requests[0]!);
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(client.getSeries).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.getSeries).toHaveBeenCalledTimes(1);
  });

  it("says so when the list cannot load, and tries again on request", async () => {
    const getSeries = vi.fn<SeriesClient["getSeries"]>()
      .mockRejectedValueOnce(new Error("Diffpanel answered 500"))
      .mockResolvedValue({ id: series.id, title: series.title, instances: [{ reviewId: "status-2026-01-05", itemId: "status", title: "Status of 2026-01-05", date: "2026-01-05" }] });
    open(requests, requests[0]!, getSeries);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load earlier reports: Diffpanel answered 500");
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(listed()).toHaveLength(1);
  });
});

describe("series in the sidebar", () => {
  const NOW = new Date(2026, 0, 12);
  const weekly = { id: "weekly-pulse", title: "Weekly Pulse" };
  const at = (review: ReviewSummary, createdAt: string): ReviewSummary => ({ ...review, createdAt });
  // The Daily status series was last published on the 10th; the one-off came on the 9th and the Weekly Pulse on the 8th.
  const daily = requests.map((request) => at(summaryOf(request), "2026-01-10T06:00:00Z"));
  const oneOff = at(summaryOf(statusReview("2026-01-09", { inSeries: false, reviewId: "one-off" })), "2026-01-09T06:00:00Z");
  const pulse = (date: string): ReviewSummary => ({
    ...summaryOf(requests[0]!), reviewId: `pulse-${date}`, title: `Pulse ${date}`, createdAt: `${date}T07:00:00Z`, series: weekly, instanceDate: date,
  });
  const all = [...daily, oneOff, pulse("2026-01-01"), pulse("2026-01-08")];
  const sidebar = (reviews: ReviewSummary[], activeId: string | null = null, onopen = vi.fn()) =>
    render(ReviewSidebar, { reviews, activeId, now: NOW, onopen });
  const rows = () => within(screen.getByRole("region", { name: "Reports" })).getAllByRole("link");
  const text = (link: HTMLElement) => link.textContent?.replace(/\s+/g, " ").trim();

  it("groups a series into one entry standing for its latest instance, and keeps a report with no series as its own", () => {
    expect(groupReviews(all).reports.map(({ title, editions, review }) => [title, editions, review.reviewId])).toEqual([
      ["Daily status", 4, "status-2026-01-08"],
      ["Status 2026-01-09", 0, "one-off"],
      ["Weekly Pulse", 2, "pulse-2026-01-08"],
    ]);
  });

  it("lists one row per series with its latest date and edition count, and counts entries, not editions", () => {
    sidebar(all);
    expect(rows().map(text)).toEqual([
      "Daily status Latest 8 Jan 2026 · Series · 4 editions",
      "Status 2026-01-09 9 Jan · Report",
      "Weekly Pulse Latest 8 Jan 2026 · Series · 2 editions",
    ]);
    expect(within(screen.getByRole("region", { name: "Reports" })).getByText("3")).toBeTruthy();
  });

  it("opens the latest instance from the series entry", async () => {
    const onopen = vi.fn();
    sidebar(all, null, onopen);
    await fireEvent.click(rows()[0]!);
    expect(onopen).toHaveBeenCalledWith("status-2026-01-08");
  });

  it("keeps the series entry current while an earlier edition is open", () => {
    sidebar(all, "status-2026-01-05");
    expect(rows().map((link) => link.getAttribute("aria-current"))).toEqual(["page", null, null]);
  });

  it("matches the filter on the series title or any edition, and still opens the latest", async () => {
    const onopen = vi.fn();
    sidebar(all, null, onopen);
    const filter = screen.getByRole("textbox", { name: "Filter reviews" });
    await fireEvent.input(filter, { target: { value: "daily" } });
    expect(rows().map(text)).toEqual(["Daily status Latest 8 Jan 2026 · Series · 4 editions"]);
    await fireEvent.input(filter, { target: { value: "pulse-2026-01-01" } });
    expect(rows().map(text)).toEqual(["Weekly Pulse Latest 8 Jan 2026 · Series · 2 editions"]);
    await fireEvent.click(rows()[0]!);
    expect(onopen).toHaveBeenCalledWith("pulse-2026-01-08");
  });

  it("shows one rail item per series when the list is collapsed", async () => {
    sidebar(all, "status-2026-01-06");
    await fireEvent.click(screen.getByRole("button", { name: "Hide the review list" }));
    const items = within(screen.getByRole("navigation", { name: "Reviews" })).getAllByRole("link");
    expect(items.map((link) => link.getAttribute("title"))).toEqual(["Daily status", "Status 2026-01-09", "Weekly Pulse"]);
    expect(items.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null, null]);
  });

  it("shows a submitted report with no series on its submitted day, as before series", () => {
    const submitted = { ...oneOff, state: "submitted" as const, submittedAt: "2026-01-11T09:00:00Z" };
    sidebar([submitted]);
    expect(rows().map(text)).toEqual(["Status 2026-01-09 11 Jan · Report"]);
  });

  it("shows the Shell with one entry for the series and opens an earlier edition from its dated list", async () => {
    open(requests, requests[0]!);
    await screen.findByRole("list", { name: "Earlier reports" });
    expect(within(screen.getByRole("region", { name: "Reports" })).getAllByRole("link")).toHaveLength(1);
    await fireEvent.click(within(listed()[1]!).getByRole("link", { name: "Status of 2026-01-06, 6 Jan 2026" }));
    await screen.findByRole("heading", { name: "Status of 2026-01-06" });
    const [entry] = within(screen.getByRole("region", { name: "Reports" })).getAllByRole("link");
    expect(entry!.getAttribute("aria-current")).toBe("page");
  });
});
