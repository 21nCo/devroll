import { cleanup, render, waitFor } from "@testing-library/svelte";
import { createReviewDecisions, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewClient, StoredReview } from "../lib/api";
import { reviewPath } from "../lib/route";
import Shell from "./Shell.svelte";

// Synthetic review only: the repository is public.
const request: ReviewRequest = {
  schema: "diffpanel.review/1", reviewId: "sample-review", revision: 1, title: "Sample review", ask: "Read the sample report.",
  requestedBy: { agent: "sample-agent" }, createdAt: "2026-12-16T09:30:00.000Z", groups: [{ id: "main", title: "Main group" }],
  items: [{
    id: "sample-report", type: "report", group: "main", title: "Sample report", summary: "A made-up report.",
    report: {
      source: "Sample tool",
      blocks: [{
        type: "table", id: "runs", title: "Sample runs", columns: [{ label: "Run" }],
        rows: [{ id: "run-one", cells: ["Run one"] }, { id: "run-two", cells: ["Run two"] }],
      }],
    },
  }],
};

/** Every scroll to a place, with the bar height the page had at that moment. */
let scrolls: { id: string; barHeight: string }[];

/** Opens a fresh page on a link to a table row, with a pinned bar of `height` px that no observer has reported yet. */
async function openLinkedRow(height: number) {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("bar") ? height : 0;
  });
  const review: StoredReview = { request, decisions: createReviewDecisions(request, "0".repeat(64), []), progress: [], replies: [], cursor: 1 };
  const client: ReviewClient = { listReviews: async () => [], getReview: async () => review, watch: () => () => undefined };
  history.replaceState(null, "", reviewPath(request.reviewId, { itemId: "sample-report", anchor: "run-two" }));
  render(Shell, { client });
  await waitFor(() => expect(scrolls).toHaveLength(1));
  return scrolls[0];
}

beforeEach(() => {
  scrolls = [];
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // jsdom has no layout, so it leaves scrollIntoView out.
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolls.push({ id: this.id, barHeight: this.closest("main")!.style.getPropertyValue("--dp-bar-height") });
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  history.replaceState(null, "", "/");
});

describe("a fresh page opened on a link to a place in a report", () => {
  it.each([
    { bar: "takes two lines", height: 104, expected: "104px" },
    { bar: "takes one line", height: 56, expected: "56px" },
    { bar: "has no layout", height: 0, expected: "56px" },
  ])("scrolls with $expected kept free when the bar $bar", async ({ height, expected }) => {
    expect(await openLinkedRow(height)).toEqual({ id: "r-sample-report--run-two", barHeight: expected });
  });
});
