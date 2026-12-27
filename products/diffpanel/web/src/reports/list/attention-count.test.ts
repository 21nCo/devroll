import { cleanup, render, screen } from "@testing-library/svelte";
import type { ReportBlock, ReviewReportItem } from "diffpanel";
import { afterEach, expect, it } from "vitest";
import ReportDetail from "../ReportDetail.svelte";

// Synthetic reports only: the repository is public.
const CARDS = 20;

const page: ReviewReportItem = {
  id: "overview", type: "report", title: "Sample overview", summary: "A synthetic report.",
  report: { source: "sample-routine", blocks: Array.from({ length: CARDS }, (): ReportBlock => ({ type: "report", to: "target" })) },
};

/** A report with its own glance, so that only the attention count walks its blocks. `walks` counts how often. */
function target(attentionItems: number) {
  const blocks: ReportBlock[] = [{
    type: "list", style: "attention",
    items: Array.from({ length: attentionItems }, (_, index) => ({ text: `Sample item ${index + 1}` })),
  }];
  const counter = { walks: 0 };
  const iterate = blocks[Symbol.iterator];
  blocks[Symbol.iterator] = function () {
    counter.walks += 1;
    return iterate.call(this);
  };
  const item: ReviewReportItem = {
    id: "target", type: "report", title: "Sample target", summary: "A synthetic report.",
    report: { source: "sample-routine", glance: { label: "Sample checks", value: "7" }, blocks },
  };
  return { item, counter };
}

const props = (item: ReviewReportItem) => ({ item: page, items: [page, item], navigate: () => {} });
const cardTexts = () => screen.getAllByRole("link", { name: /Sample target/ }).map((card) => card.textContent);

afterEach(cleanup);

it("walks a report once for all of its cards, and once more for a new revision", async () => {
  const first = target(2);
  const { rerender } = render(ReportDetail, props(first.item));
  expect(cardTexts()).toEqual(Array(CARDS).fill(expect.stringContaining("2 to look at")));
  expect(first.counter.walks).toBe(1);

  const next = target(3);
  await rerender(props(next.item));
  expect(cardTexts()).toEqual(Array(CARDS).fill(expect.stringContaining("3 to look at")));
  expect(next.counter.walks).toBe(1);
});
