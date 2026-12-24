import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createReviewDecisions, reduceReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import type { DecisionClient, ReviewClient, StoredReview } from "../../lib/api";
import { parseRoute, reviewPath } from "../../lib/route";
import Shell from "../../shell/Shell.svelte";

const request = monday as ReviewRequest;
const path = (itemId: string, anchor?: string) => reviewPath(request.reviewId, { itemId, anchor });
const detail = () => within(screen.getByRole("article"));
const summaryLink = () => within(document.getElementById("r-weekly-pulse--summary")!).getByRole("link", { name: "Build health" });

function stored(request: ReviewRequest): StoredReview {
  return {
    request,
    decisions: createReviewDecisions(request, "0".repeat(64), []),
    progress: [],
    replies: [],
    cursor: 1,
  };
}

function open(itemId?: string, anchor?: string, review = stored(request)) {
  const url = reviewPath(request.reviewId);
  history.replaceState(null, "", itemId === undefined ? url : path(itemId, anchor));
  const client: ReviewClient & DecisionClient = {
    listReviews: async () => [{
      reviewId: request.reviewId, title: request.title, revision: request.revision, createdAt: request.createdAt,
      state: "open", submittedAt: null, url, apiUrl: `/api/reviews/${request.reviewId}`,
    }],
    getReview: vi.fn(async () => review),
    watch: () => () => {},
    async applyDecision(_reviewId, _revision, change) {
      if (change.type !== "decide") throw new Error("Expected a decision");
      const result = reduceReviewDecisions(review.request, review.decisions, { ...change, decidedAt: request.createdAt });
      if (!result.ok) throw new Error(result.reason);
      review.decisions = result.decisions;
      return review.decisions;
    },
  };
  render(Shell, { client });
  return client;
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("review item URLs", () => {
  it.each([".", "..", "~start", "~!escape", "report / 雪?#%", "line\nnext", String.fromCharCode(0xd800)])("round-trips the segment %j", (id) => {
    const pathname = new URL(reviewPath(id, { itemId: id, anchor: id }), location.origin).pathname;
    expect(parseRoute(pathname)).toEqual({ kind: "review", reviewId: id, item: { itemId: id, anchor: id } });
  });

  it("keeps an oversized anchor out of the HTTP path while preserving its destination", () => {
    const anchor = "x".repeat(20_000);
    const url = new URL(path("worker-review", anchor), location.origin);
    expect(url.pathname).toBe(reviewPath(request.reviewId));
    expect(parseRoute(url.pathname, url.hash)).toEqual({ kind: "review", reviewId: request.reviewId, item: { itemId: "worker-review", anchor } });
  });

  it.each(["/r/review/r/", "/r/review/r/%GG", "/r/review/r/item/a", "/r/review/r/item/a/%GG", "/r/review/r/item/a/anchor/extra"])("rejects %s", (url) => {
    expect(parseRoute(url)).toEqual({ kind: "unknown" });
  });
});

describe("linked reports", () => {
  it("returns to the item that was selected on the base review page even after it was decided", async () => {
    open();
    const title = "Retry the nightly build once when it stops early";
    await screen.findByRole("heading", { name: "Weekly pulse" });
    await fireEvent.click(within(screen.getByRole("region", { name: "Needs your decision" })).getByRole("button", { name: /^Retry the nightly build/ }));
    await screen.findByRole("heading", { name: title });
    await fireEvent.click(detail().getByRole("button", { name: /^Retry once/ }));
    await waitFor(() => expect(detail().getByTestId("outcome").textContent).toMatch(/^Decided:/));
    await fireEvent.click(within(screen.getByRole("region", { name: "Report cards" })).getByRole("button", { name: /^Weekly pulse/ }));
    await screen.findByRole("heading", { name: "Weekly pulse" });
    history.back();
    await screen.findByRole("heading", { name: title });
    expect(location.pathname).toBe(path("retry-nightly"));
  });

  it("returns to the decision a review without a bundle opened on, even after it was decided", async () => {
    const withoutBundle = { ...request };
    delete withoutBundle.bundle;
    open(undefined, undefined, stored(withoutBundle));
    const title = "Retry the nightly build once when it stops early";
    await screen.findByRole("heading", { name: title });
    await fireEvent.click(detail().getByRole("button", { name: /^Retry once/ }));
    await waitFor(() => expect(detail().getByTestId("outcome").textContent).toMatch(/^Decided:/));
    await fireEvent.click(within(screen.getByRole("region", { name: "Report cards" })).getByRole("button", { name: /^Weekly pulse/ }));
    await screen.findByRole("heading", { name: "Weekly pulse" });
    history.back();
    await screen.findByRole("heading", { name: title });
    expect(location.pathname).toBe(path("retry-nightly"));
  });

  it("returns to the main report a bundle opened on", async () => {
    open();
    await screen.findByRole("heading", { name: "Weekly pulse" });
    await fireEvent.click(within(screen.getByRole("region", { name: "Report cards" })).getByRole("button", { name: /^Flaky tests/ }));
    await screen.findByRole("heading", { name: "Flaky tests" });
    history.back();
    await screen.findByRole("heading", { name: "Weekly pulse" });
    expect(location.pathname).toBe(path("weekly-pulse"));
  });

  it("shows an unavailable item link without selecting a different item", async () => {
    open("removed-report");
    expect(await screen.findByText("This item is no longer available in the review.")).toBeTruthy();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("refreshes the active review without leaving an anchor and can go Back after its destination is removed", async () => {
    const client = open("weekly-pulse");
    await screen.findByRole("heading", { name: "Weekly pulse" });
    await fireEvent.click(detail().getByRole("link", { name: "two tests flaked" }));
    await screen.findByRole("heading", { name: "Flaky tests" });
    const sidebar = within(screen.getByRole("complementary", { name: "Reviews" }));
    const refresh = sidebar.getByRole("link", { name: /^Monday review,/ });
    await fireEvent.click(refresh);
    await waitFor(() => expect(client.getReview).toHaveBeenCalledTimes(2));
    expect(location.pathname).toBe(path("flaky-tests", "flaky-list"));
    expect(detail().getByRole("button", { name: "Back to Weekly pulse" })).toBeTruthy();

    const root = request.items.find((item) => item.id === "weekly-pulse");
    if (root?.type !== "report") throw new Error("The fixture needs its main report");
    vi.mocked(client.getReview).mockResolvedValue(stored({
      ...request, revision: 2, groups: [], items: [{ ...root, report: { ...root.report, blocks: [] } }],
    }));
    await fireEvent.click(refresh);
    await screen.findByText("This item is no longer available in the review.");
    await fireEvent.click(screen.getByRole("button", { name: "Back to Weekly pulse" }));
    await screen.findByRole("heading", { name: "Weekly pulse" });
    expect(location.pathname).toBe(path("weekly-pulse"));
  });

  it("opens report and decision links in place, and gives outside links a new tab", async () => {
    open("weekly-pulse");
    await screen.findByRole("heading", { name: "Weekly pulse" });
    const summary = summaryLink();
    expect(summary.getAttribute("href")).toBe(path("build-health"));
    let intercepted = true;
    window.addEventListener("click", (event) => {
      intercepted = event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
    await fireEvent.click(summary, { ctrlKey: true });
    expect(intercepted).toBe(false);
    expect(location.pathname).toBe(path("weekly-pulse"));
    const external = detail().getAllByRole("link").find((link) => link.getAttribute("href")?.startsWith("https://"));
    expect(external?.getAttribute("target")).toBe("_blank");
    expect(external?.getAttribute("rel")).toBe("noopener noreferrer");
    await fireEvent.click(summary);
    await screen.findByRole("heading", { name: "Build health" });
    const evidence = detail().getByRole("link", { name: "Open with evidence" });
    expect(evidence.getAttribute("href")).toBe(path("retry-nightly"));
    await fireEvent.click(evidence);
    await screen.findByRole("heading", { name: "Retry the nightly build once when it stops early" });
    expect(location.pathname).toBe(path("retry-nightly"));
    await fireEvent.click(detail().getByRole("button", { name: "Back to Build health" }));
    await screen.findByRole("heading", { name: "Build health" });
  });

  it("shows both levels of parent and returns after two linked hops without reloading", async () => {
    const client = open("weekly-pulse");
    await screen.findByRole("heading", { name: "Weekly pulse" });
    const card = detail().getByRole("link", { name: /Build health.*Ran partly/ });
    expect(card.textContent).toContain("38 of 40");
    await fireEvent.click(summaryLink());
    await screen.findByRole("heading", { name: "Build health" });
    await fireEvent.click(detail().getByRole("link", { name: "Tue" }));
    await screen.findByRole("heading", { name: "Flaky tests" });
    expect(location.pathname).toBe(path("flaky-tests", "flaky-list"));
    const breadcrumb = within(detail().getByRole("navigation", { name: "Breadcrumb" }));
    expect(breadcrumb.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Monday review", path("weekly-pulse")],
      ["Weekly pulse", path("weekly-pulse")],
      ["Build health", path("build-health")],
    ]);
    expect(breadcrumb.getByText("Flaky tests").getAttribute("aria-current")).toBe("page");
    expect(document.activeElement?.id).toBe("r-flaky-tests--flaky-list");
    await fireEvent.click(detail().getByRole("button", { name: "Back to Build health" }));
    await screen.findByRole("heading", { name: "Build health" });
    await fireEvent.click(detail().getByRole("button", { name: "Back to Weekly pulse" }));
    await screen.findByRole("heading", { name: "Weekly pulse" });
    expect(location.pathname).toBe(path("weekly-pulse"));
    expect(client.getReview).toHaveBeenCalledTimes(1);
    history.forward();
    await screen.findByRole("heading", { name: "Build health" });
  });

  it("opens a deep-linked row inside a folded section and focuses the row", async () => {
    open("worker-review", "slow-run");
    await screen.findByRole("heading", { name: "Worker review" });
    const row = detail().getByRole("row", { name: /example-run-7/ });
    expect(row.closest("details")?.open).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(row));
  });
});
