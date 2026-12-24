import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import type { ReviewReportItem } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";

// Synthetic tables only: the repository is public.

const ITEM: ReviewReportItem = {
  id: "weekly", type: "report", title: "Sample report", summary: "A synthetic report.",
  report: {
    source: "sample-routine",
    blocks: [{
      type: "table", id: "repos", title: "Repositories",
      columns: [{ label: "Repo" }, { label: "Owner" }],
      rows: [
        { cells: ["beta", "Report team"], link: { to: "other", at: "top" } },
        { cells: ["alpha", "Outside team"], link: { url: "https://example.com/alpha" } },
        { cells: ["gamma", "Plain team"] },
      ],
    }],
  },
};
const OTHER: ReviewReportItem = {
  id: "other", type: "report", title: "Other report", summary: "A synthetic report.",
  report: { source: "sample-routine", blocks: [{ type: "text", id: "top", text: "Other." }] },
};

const open = vi.fn();
const navigate = vi.fn();

function show(mode: "app" | "export" = "app") {
  const { container } = render(ReportDetail, { item: ITEM, items: [ITEM, OTHER], mode, navigate });
  return within(container.querySelector<HTMLElement>('[data-block="table"]')!);
}

beforeEach(() => {
  vi.stubGlobal("open", open);
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a click on a linked table row", () => {
  it.each([
    ["Ctrl", { ctrlKey: true }],
    ["Command", { metaKey: true }],
    ["Ctrl and Shift", { ctrlKey: true, shiftKey: true }],
  ])("opens the report in a new tab with %s held", async (_name, keys) => {
    const table = show();
    await fireEvent.click(table.getByText("Report team"), keys);
    const link = table.getByRole<HTMLAnchorElement>("link", { name: "beta" });
    expect(link.href).toMatch(/#r-other--top$/);
    expect(open.mock.calls).toEqual([[link.href, "_blank", "noopener"]]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("follows the link in place without a held key", async () => {
    await fireEvent.click(show().getByText("Report team"));
    expect(navigate.mock.calls).toEqual([[{ to: "other", at: "top" }, "weekly"]]);
    expect(open).not.toHaveBeenCalled();
  });

  it("clicks an outside link once, so only one tab opens", async () => {
    const table = show();
    const clicked = vi.fn((event: Event) => event.preventDefault());
    table.getByRole("link", { name: "alpha" }).addEventListener("click", clicked);
    await fireEvent.click(table.getByText("Outside team"), { ctrlKey: true });
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("leaves a Ctrl click on the link itself to the browser", async () => {
    await fireEvent.click(show().getByRole("link", { name: "beta" }), { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does nothing with Ctrl held on a row without a link", async () => {
    await fireEvent.click(show().getByText("Plain team"), { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does nothing with Ctrl held while text is selected", async () => {
    const cell = show().getByText("Report team");
    window.getSelection()!.selectAllChildren(cell);
    expect(window.getSelection()!.toString()).toContain("Report team");
    await fireEvent.click(cell, { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does nothing with Ctrl held in an export", async () => {
    const table = show("export");
    const clicked = vi.fn();
    table.getByRole("link", { name: "beta" }).addEventListener("click", clicked);
    await fireEvent.click(table.getByText("Report team"), { ctrlKey: true });
    expect(clicked).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});
