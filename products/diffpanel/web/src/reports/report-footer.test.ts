import { cleanup, render } from "@testing-library/svelte";
import type { ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReceiptControls } from "./model";
import ReportDetail from "./ReportDetail.svelte";

// Synthetic reports only: the repository is public.
const ITEM: ReviewReportItem = {
  id: "weekly", type: "report", title: "Sample report", summary: "A synthetic report.",
  report: { source: "sample-routine", blocks: [{ type: "text", text: "Sample text." }] },
};

/** The text of the line at the foot of the report, trimmed at its ends only. */
function footerLine(receipt: ReceiptControls["receipt"]): string {
  const receiptControls: ReceiptControls = { receipt, locked: false, busy: false, onchange: vi.fn() };
  const { container } = render(ReportDetail, { item: ITEM, items: [ITEM], receiptControls });
  return container.querySelector("footer .row")!.textContent!.trim();
}

afterEach(cleanup);

describe("the line at the foot of a report", () => {
  it("has one space between its two sentences when the report was read", () => {
    expect(footerLine({ itemId: "weekly", readAt: "2026-12-14T08:00:00.000Z", decisionAsked: [] })).toBe("No decision needed. Marked read.");
  });

  it("has only the first sentence without a read receipt", () => {
    expect(footerLine(undefined)).toBe("No decision needed.");
  });
});
