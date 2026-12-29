import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import viteWeek from "../../../../examples/reports/vite-week.json";
import type { DecisionClient, ReportClient, ReviewClient, ReviewSummary, StoredReview } from "../../lib/api";
import { reviewPath } from "../../lib/route";
import ReviewSidebar from "../../shell/ReviewSidebar.svelte";
import Shell from "../../shell/Shell.svelte";
import { groupReviews } from "../../lib/sidebar";
import { standaloneReport } from "./model";

// Synthetic reviews only: the repository is public.
const NOW = new Date(2026, 11, 17, 12, 0);
const AT = "2026-12-14T09:30:00.000Z";
const vite = viteWeek as unknown as ReviewRequest;

function stored(request: ReviewRequest): StoredReview {
  return { request, decisions: createReviewDecisions(request, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
}

function summary(request: ReviewRequest, decisionItems: number | undefined, state: "open" | "submitted" = "open"): ReviewSummary {
  return {
    reviewId: request.reviewId, title: request.title, revision: request.revision, createdAt: request.createdAt, state,
    submittedAt: null, decisionItems, url: reviewPath(request.reviewId), apiUrl: `/api/reviews/${request.reviewId}`,
  };
}

/** A daemon stand-in that records receipts through the same reducer the daemon uses. */
function open(review: StoredReview, listed: ReviewSummary[] = [summary(review.request, 0)]) {
  history.replaceState(null, "", reviewPath(review.request.reviewId));
  const client: ReviewClient & ReportClient & DecisionClient = {
    listReviews: async () => listed,
    getReview: vi.fn(async () => review),
    watch: () => () => {},
    applyDecision: async () => review.decisions,
    async applyReportChange(_reviewId, _revision, { type, ...fields }) {
      const result = reduceReviewDecisions(review.request, review.decisions, { type, at: AT, ...fields } as never);
      if (!result.ok) throw new Error(result.reason);
      review = { ...review, decisions: result.decisions };
      return review.decisions;
    },
  };
  render(Shell, { client, now: NOW });
  return client;
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("what makes a review standalone", () => {
  const withItems = (items: ReviewRequest["items"], bundle?: ReviewRequest["bundle"]): ReviewRequest => ({ ...vite, items, ...(bundle ? { bundle } : {}) });
  const report = vite.items[0]!;
  const decision = (monday as unknown as ReviewRequest).items.find((item) => item.type !== "report")!;

  it("is exactly one report item with no bundle", () => {
    expect(standaloneReport(vite)).toBe(report);
    expect(standaloneReport(withItems([report, decision]))).toBeUndefined();
    expect(standaloneReport(withItems([report, { ...report, id: "other" }]))).toBeUndefined();
    expect(standaloneReport(withItems([decision]))).toBeUndefined();
    expect(standaloneReport(withItems([report], { title: "Bundle", main: report.id, period: "A week" }))).toBeUndefined();
  });
});

describe("the standalone report view", () => {
  it("opens the Vite example full width with nothing to submit", async () => {
    open(stored(vite));
    const heading = within(await screen.findByRole("article")).getByRole("heading", { level: 2 });
    expect(heading.textContent).toBe(vite.items[0]!.title);
    expect(screen.queryByRole("button", { name: /Submit|Accept the rest/ })).toBeNull();
    expect(screen.queryByTestId("progress")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    // No list, report strip or decision footer: the report is the only pane in the review.
    expect(screen.queryByRole("region", { name: /Items/ })).toBeNull();
    expect(document.querySelector(".listpane")).toBeNull();
    expect(document.querySelector(".split.standalone")).toBeTruthy();
    expect(screen.getByRole("button", { name: /JSON/ })).toBeTruthy();
  });

  it("is labelled a standalone report in the header and above its title", async () => {
    open(stored(vite));
    const article = await screen.findByRole("article");
    expect(within(article).getByText("Standalone report")).toBeTruthy();
    expect(within(screen.getByTestId("receipt-state")).getByText("Standalone report")).toBeTruthy();
    expect(within(article).queryByText("Report")).toBeNull();
  });

  it("keeps the plain label on a report beside a decision", async () => {
    const decision = { ...(monday as unknown as ReviewRequest).items.find((item) => item.type !== "report")!, group: "g" };
    const request = { ...vite, reviewId: "one-of-each", items: [vite.items[0]!, decision], groups: [{ id: "g", title: "Group" }] } as ReviewRequest;
    open(stored(request), [summary(request, 1)]);
    await fireEvent.click(within(await screen.findByRole("region", { name: "Report cards" })).getByRole("button"));
    const article = await screen.findByRole("article", { name: vite.items[0]!.title });
    expect(within(article).getByText("Report")).toBeTruthy();
    expect(screen.queryByText("Standalone report")).toBeNull();
  });

  it("names the report's series above the title and in the receipt bar", async () => {
    const item = standaloneReport(vite)!;
    const series = { id: "build-reports", title: "Weekly build reports" };
    open(stored({ ...vite, items: [{ ...item, report: { ...item.report, series } }] }));

    const label = `Part of the series ${series.title}`;
    const article = await screen.findByRole("article");
    expect(within(article).getByText(label)).toBeTruthy();
    expect(within(screen.getByTestId("receipt-state")).getByText(label).getAttribute("title")).toBe(label);
    expect(screen.queryByText("Standalone report")).toBeNull();
  });

  it("shows the report as read once it is opened, and acknowledged after Acknowledge", async () => {
    open(stored(vite));
    const state = await screen.findByTestId("receipt-state");
    expect(state.textContent).toContain("Not acknowledged");
    await waitFor(() => expect(state.textContent).toContain("Read"));
    expect(state.textContent).not.toContain("Not read yet");
    await fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));
    await waitFor(() => expect(within(state).getByText("Acknowledged")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: /Undo acknowledgement/ }));
    await waitFor(() => expect(within(state).getByText("Not acknowledged")).toBeTruthy());
  });

  it("shows the receipt state a stored review already has", async () => {
    const review = stored(vite);
    review.decisions = {
      ...review.decisions,
      reports: [{ itemId: vite.items[0]!.id, readAt: AT, acknowledgedAt: AT, decisionAsked: [] }],
    };
    open(review);
    const state = await screen.findByTestId("receipt-state");
    expect(within(state).getByText("Read")).toBeTruthy();
    expect(within(state).getByText("Acknowledged")).toBeTruthy();
  });

  it("keeps Reopen for a standalone report that was already submitted, and still offers no Submit", async () => {
    const review = stored(vite);
    review.decisions = { ...review.decisions, state: "submitted", submittedAt: AT };
    open(review);
    await screen.findByRole("article");
    expect(screen.getByRole("button", { name: /Reopen/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Submit|Accept the rest/ })).toBeNull();
    expect(within(screen.getByTestId("receipt-state").closest(".progress") as HTMLElement).getByText(/Submitted/)).toBeTruthy();
  });

  it("shows the report when a saved item URL names an item a later revision removed", async () => {
    const review = stored(vite);
    open(review);
    history.replaceState(null, "", reviewPath(review.request.reviewId, { itemId: "removed-item" }));
    window.dispatchEvent(new PopStateEvent("popstate"));
    const article = await screen.findByRole("article");
    expect(within(article).getByRole("heading", { level: 2 }).textContent).toBe(vite.items[0]!.title);
    expect(screen.queryByText("This item is no longer available in the review.")).toBeNull();
  });

  it("opens a review with one report and one decision item as a review", async () => {
    const report = vite.items[0]!;
    const decision = (monday as unknown as ReviewRequest).items.find((item) => item.type !== "report")!;
    const request: ReviewRequest = { ...vite, reviewId: "one-of-each", items: [report, { ...decision, group: "g" } as never], groups: [{ id: "g", title: "Group" }] };
    open(stored(request), [summary(request, 1)]);
    await screen.findByTestId("progress");
    expect(screen.getByTestId("progress").textContent).toBe("0 of 1 decided");
    expect(document.querySelector(".listpane")).toBeTruthy();
    expect(document.querySelector(".split.standalone")).toBeNull();
    expect(screen.getByRole("button", { name: /Submit/ })).toBeTruthy();
  });
});

describe("the Reports section of the sidebar", () => {
  const decisionReview = { ...summary(vite, 2), reviewId: "decide-me", title: "Decide the sample rollout", createdAt: "2026-12-16T09:00:00.000Z" };
  const older = { ...summary(vite, 0), reviewId: "older-report", title: "Older sample report", createdAt: "2026-12-10T09:00:00.000Z" };
  const newer = { ...summary(vite, 0), reviewId: "newer-report", title: "Newer sample report", createdAt: "2026-12-15T09:00:00.000Z" };
  const bundle = { ...summary(monday as unknown as ReviewRequest, 0), reviewId: "report-bundle", title: "A bundle of reports", createdAt: "2026-12-12T09:00:00.000Z" };
  const oldDaemon = { ...decisionReview, reviewId: "no-count", title: "From an older daemon", decisionItems: undefined };

  const sidebar = (reviews: ReviewSummary[], activeId: string | null = null) =>
    render(ReviewSidebar, { reviews, activeId, now: NOW, onopen: vi.fn() });
  const section = (name: string) => screen.getByRole("region", { name });
  const titles = (name: string) => within(section(name)).queryAllByRole("link").map((link) => link.querySelector(".t")?.textContent);

  it("lists standalone reports and bundles with no decision items, newest first, apart from decision reviews", () => {
    sidebar([older, decisionReview, bundle, newer, oldDaemon]);
    expect(titles("Reports")).toEqual(["Newer sample report", "A bundle of reports", "Older sample report"]);
    expect(titles("Needs you")).toEqual(["Decide the sample rollout", "From an older daemon"]);
    expect(within(section("Reports")).getByText("3")).toBeTruthy();
    expect(screen.getByText("2 waiting · reviews from any agent over MCP")).toBeTruthy();
  });

  it("keeps a report out of Submitted and filters across the sections", async () => {
    sidebar([{ ...older, state: "submitted", submittedAt: "2026-12-11T09:00:00.000Z" }, { ...decisionReview, state: "submitted", submittedAt: "2026-12-17T09:00:00.000Z" }]);
    expect(titles("Reports")).toEqual(["Older sample report"]);
    expect(titles("Submitted")).toEqual(["Decide the sample rollout"]);
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter reviews" }), { target: { value: "older" } });
    expect(titles("Reports")).toEqual(["Older sample report"]);
    expect(titles("Submitted")).toEqual([]);
  });

  it("shows no Reports section while there is no report to read", () => {
    sidebar([decisionReview]);
    expect(screen.queryByRole("region", { name: "Reports" })).toBeNull();
    expect(groupReviews([decisionReview]).reports).toEqual([]);
  });

  it("opens a listed report from the sidebar", async () => {
    const onopen = vi.fn();
    render(ReviewSidebar, { reviews: [newer], activeId: "newer-report", now: NOW, onopen });
    const link = within(section("Reports")).getByRole("link", { name: /Newer sample report/ });
    expect(link.getAttribute("aria-current")).toBe("page");
    await fireEvent.click(link);
    expect(onopen).toHaveBeenCalledWith("newer-report");
  });
});
