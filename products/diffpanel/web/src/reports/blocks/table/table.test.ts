import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import { validateReviewRequest, type ReportBlock, type ReportLink, type ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";
import { revealAnchor } from "../../model";
import { matchesFilter, nextSort, parseNumber, sortKey, sortRows, type TableBlock } from "./model";

// Synthetic tables only: the repository is public.

function report(blocks: ReportBlock[]): ReviewReportItem {
  return { id: "weekly", type: "report", title: "Sample report", summary: "A synthetic report.", report: { source: "sample-routine", blocks } };
}
const OTHER: ReviewReportItem = { ...report([{ type: "text", id: "top", text: "Other." }]), id: "other", title: "Other report" };

function show(table: TableBlock, options: { mode?: "app" | "export"; navigate?: (link: ReportLink, from: string) => void } = {}) {
  const item = report([table]);
  // Every fixture must be a valid report, so the table shows what the schema lets through.
  const validation = validateReviewRequest({
    schema: "diffpanel.review/1", reviewId: "sample", revision: 1, title: "Sample", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [], items: [item, OTHER],
  });
  expect(validation.valid, JSON.stringify(validation)).toBe(true);
  const { container } = render(ReportDetail, { item, items: [item, OTHER], mode: options.mode ?? "app", navigate: options.navigate });
  return container.querySelector<HTMLElement>('[data-block="table"]')!;
}

const TABLE: TableBlock = {
  type: "table", id: "repos", title: "Repositories", filter: true, note: "Sample counts.",
  columns: [{ label: "Repo", sort: "text" }, { label: "Merged", align: "right", sort: "number" }, { label: "Owner" }],
  rows: [
    { id: "row-beta", cells: ["beta", "1,204", "Sample team"], tone: "warn", link: { to: "other", at: "top" } },
    { cells: ["Alpha", "", "Sample team"], link: { url: "https://example.com/alpha" } },
    { id: "row-gamma", cells: ["gamma", "about 9", "Other team"], sort: [null, 9, null], tone: "danger" },
    { cells: ["", "-3", "Other team"] },
    { cells: ["delta", "—", "Sample team"] },
  ],
};

/** The first cell of each visible row, in display order. */
const firstCells = (table: HTMLElement) =>
  [...table.querySelectorAll<HTMLTableRowElement>("tbody tr:not([hidden]):not([data-empty])")].map((row) => row.cells[0]!.textContent!.trim());
const sortButton = (table: HTMLElement, name: string) => within(table).getByRole("button", { name: new RegExp(`^${name}`) });

afterEach(cleanup);

describe("table model", () => {
  it("reads the number in a cell, or none", () => {
    expect(["1,204", "-3.5%", "12 ms", "−2", "1e3", ".5 s", "-.25", "12, 14", "1\u202f204", "1 204 500", "1e2 345", "Mar 3 2026", "", "—", "n/a"].map(parseNumber))
      .toEqual([1204, -3.5, 12, -2, 1000, 0.5, -0.25, 12, 1204, 1204500, 100, 3, undefined, undefined, undefined]);
  });

  it("uses a row's sort key for number columns, falling back to the cell", () => {
    expect(sortKey(TABLE.rows[2]!, 1, "number")).toBe(9);
    expect(sortKey(TABLE.rows[0]!, 1, "number")).toBe(1204);
    expect(sortKey(TABLE.rows[4]!, 1, "number")).toBeUndefined();
    expect(sortKey(TABLE.rows[3]!, 0, "text")).toBeUndefined();
  });

  it("keeps the agent's order without a sort and for ties, and leaves the input alone", () => {
    const tie: TableBlock = { ...TABLE, rows: [{ cells: ["b", "1", ""] }, { cells: ["a", "1", ""] }] };
    expect(sortRows(tie, { column: 1, dir: "desc" }).map((row) => row.cells[0])).toEqual(["b", "a"]);
    expect(sortRows(TABLE, undefined)).toEqual(TABLE.rows);
    sortRows(TABLE, { column: 0, dir: "asc" });
    expect(TABLE.rows[0]!.cells[0]).toBe("beta");
  });

  it("starts numbers high first and text A to Z, then flips", () => {
    expect(nextSort(TABLE, undefined, 1)).toEqual({ column: 1, dir: "desc" });
    expect(nextSort(TABLE, undefined, 0)).toEqual({ column: 0, dir: "asc" });
    expect(nextSort(TABLE, { column: 0, dir: "asc" }, 0)).toEqual({ column: 0, dir: "desc" });
    expect(nextSort(TABLE, { column: 0, dir: "asc" }, 1)).toEqual({ column: 1, dir: "desc" });
  });

  it("matches any cell, ignoring case", () => {
    expect(matchesFilter(TABLE.rows[2]!, "OTHER")).toBe(true);
    expect(matchesFilter(TABLE.rows[2]!, "alpha")).toBe(false);
    expect(matchesFilter(TABLE.rows[2]!, "  ")).toBe(true);
    expect(matchesFilter({ cells: ["ΟΔΟΣ"] }, "οδος")).toBe(true);
    expect(matchesFilter({ cells: ["Straße"] }, "STRASSE")).toBe(true);
    expect(matchesFilter({ cells: ["\u039f\u03a3"] }, "\u03a3")).toBe(true);
    expect(matchesFilter({ cells: ["ΟΔΟΣ"] }, "οδoς")).toBe(false);
  });
});

describe("the table block", () => {
  it("renders the title, header, rows in the agent's order and the note", () => {
    const table = show(TABLE);
    expect(table.id).toBe("r-weekly--repos");
    expect(within(table).getByRole("table")).toBeTruthy();
    expect([...table.querySelectorAll("th")].map((th) => th.textContent!.replace(/[↕↑↓]/g, "").trim())).toEqual(["Repo", "Merged", "Owner"]);
    expect(within(table).queryByRole("button", { name: /^Owner/ })).toBeNull();
    expect(firstCells(table)).toEqual(["beta", "Alpha", "gamma", "", "delta"]);
    expect(within(table).getByText("Sample counts.")).toBeTruthy();
    expect(table.querySelector("td.right")!.textContent!.trim()).toBe("1,204");
  });

  it("sorts a number column high first, then low first, with empty values last both ways", async () => {
    const table = show(TABLE);
    const merged = sortButton(table, "Merged");
    await fireEvent.click(merged);
    expect(firstCells(table)).toEqual(["beta", "gamma", "", "Alpha", "delta"]);
    expect(merged.closest("th")!.getAttribute("aria-sort")).toBe("descending");
    await fireEvent.click(merged);
    expect(firstCells(table)).toEqual(["", "gamma", "beta", "Alpha", "delta"]);
    expect(merged.closest("th")!.getAttribute("aria-sort")).toBe("ascending");
  });

  it("sorts a text column A to Z, then Z to A, ignoring case, with empty values last both ways", async () => {
    const table = show(TABLE);
    const repo = sortButton(table, "Repo");
    await fireEvent.click(repo);
    expect(firstCells(table)).toEqual(["Alpha", "beta", "delta", "gamma", ""]);
    expect(repo.closest("th")!.getAttribute("aria-sort")).toBe("ascending");
    await fireEvent.click(repo);
    expect(firstCells(table)).toEqual(["gamma", "delta", "beta", "Alpha", ""]);
    expect(sortButton(table, "Merged").closest("th")!.hasAttribute("aria-sort")).toBe(false);
  });

  it("narrows rows with the filter, ignoring case, and shows a count", async () => {
    const table = show(TABLE);
    const filter = within(table).getByRole("searchbox", { name: "Filter Repositories" });
    expect(table.querySelector("[data-count]")!.textContent).toBe("");
    await fireEvent.input(filter, { target: { value: "OTHER team" } });
    expect(firstCells(table)).toEqual(["gamma", ""]);
    expect(table.querySelector("[data-count]")!.textContent).toBe("2 of 5 rows");
    await fireEvent.click(sortButton(table, "Repo"));
    expect(firstCells(table)).toEqual(["gamma", ""]);
    await fireEvent.input(filter, { target: { value: "nothing like this" } });
    expect(firstCells(table)).toEqual([]);
    expect(table.querySelector("[data-count]")!.textContent).toBe("0 of 5 rows");
    expect(within(table).getByText("No rows match “nothing like this”.")).toBeTruthy();
    await fireEvent.input(filter, { target: { value: "" } });
    expect(firstCells(table)).toHaveLength(5);
    expect(table.querySelector("[data-count]")!.textContent).toBe("");
  });

  it("has no filter box unless the table asks for one", () => {
    const table = show({ ...TABLE, filter: undefined });
    expect(within(table).queryByRole("searchbox")).toBeNull();
  });

  it("colours rows by tone", () => {
    const rows = [...show(TABLE).querySelectorAll("tbody tr")];
    expect(rows.map((row) => row.className.match(/tone-(\w+)/)![1])).toEqual(["warn", "none", "danger", "none", "none"]);
  });

  it("follows a row's link in place, from the link or anywhere on the row", async () => {
    const navigate = vi.fn();
    const table = show(TABLE, { navigate });
    const link = within(table).getByRole("link", { name: "beta" });
    expect(link.getAttribute("href")).toBe("#r-other--top");
    await fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith({ to: "other", at: "top" }, "weekly");
    await fireEvent.click(link.closest("tr")!.cells[2]!);
    expect(navigate).toHaveBeenCalledTimes(2);
    await fireEvent.click(within(table).getByText("gamma"));
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("opens a row's outside link in a new tab without the in-place navigation", async () => {
    const navigate = vi.fn();
    const table = show(TABLE, { navigate });
    const link = within(table).getByRole("link", { name: "Alpha" });
    expect(link.getAttribute("href")).toBe("https://example.com/alpha");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    await fireEvent.click(link);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps row links as in-page anchors in export mode", async () => {
    const navigate = vi.fn();
    const table = show(TABLE, { mode: "export", navigate });
    await fireEvent.click(within(table).getByRole("link", { name: "beta" }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("renders each row id as an anchor, and a link to a filtered-out row clears the filter", async () => {
    const table = show(TABLE);
    const gamma = table.querySelector<HTMLTableRowElement>("#r-weekly--row-gamma")!;
    expect(gamma.cells[0]!.textContent!.trim()).toBe("gamma");
    expect(table.querySelector("#r-weekly--row-beta")).toBeTruthy();
    await fireEvent.input(within(table).getByRole("searchbox"), { target: { value: "alpha" } });
    expect(gamma.hidden).toBe(true);
    expect(revealAnchor(document, "weekly", "row-gamma")).toBe(true);
    expect(gamma.hidden).toBe(false);
    expect(within(table).getByRole<HTMLInputElement>("searchbox").value).toBe("");
    expect(document.activeElement).toBe(gamma);
  });

  it("marks sort keys for a static export", () => {
    const rows = [...show(TABLE).querySelectorAll<HTMLTableRowElement>("tbody tr")];
    expect(rows.map((row) => row.cells[1]!.dataset.v)).toEqual(["1204", "", "9", "-3", ""]);
    expect(rows.map((row) => row.cells[0]!.dataset.v)).toEqual(["beta", "Alpha", "gamma", "", "delta"]);
  });

  it("stops filtering when a revision turns the table's filter off", async () => {
    const item = report([TABLE]);
    const view = render(ReportDetail, { item, items: [item, OTHER] });
    const table = () => view.container.querySelector<HTMLElement>('[data-block="table"]')!;
    await fireEvent.input(within(table()).getByRole("searchbox"), { target: { value: "alpha" } });
    expect(firstCells(table())).toEqual(["Alpha"]);
    const revised = report([{ ...TABLE, filter: false }]);
    await view.rerender({ item: revised, items: [revised, OTHER] });
    expect(within(table()).queryByRole("searchbox")).toBeNull();
    expect(firstCells(table())).toHaveLength(5);
  });

  it("drops a sort whose column a revision makes unsortable", async () => {
    const item = report([TABLE]);
    const view = render(ReportDetail, { item, items: [item, OTHER] });
    const table = () => view.container.querySelector<HTMLElement>('[data-block="table"]')!;
    await fireEvent.click(sortButton(table(), "Repo"));
    expect(firstCells(table())[0]).toBe("Alpha");
    const revised = report([{ ...TABLE, columns: [{ label: "Repo" }, ...TABLE.columns.slice(1)] }]);
    await view.rerender({ item: revised, items: [revised, OTHER] });
    expect(firstCells(table())).toEqual(["beta", "Alpha", "gamma", "", "delta"]);
    expect(table().querySelector("th[aria-sort]")).toBeNull();
  });

  it("names a linked row whose first cell is blank", () => {
    const table = show({ ...TABLE, rows: [{ cells: [" ", "1", "x"], link: { to: "other" } }, { cells: ["", "2", "y"], link: { url: "https://example.com/y" } }] });
    expect(within(table).getByRole("link", { name: "Open" })).toBeTruthy();
    expect(within(table).getByRole("link", { name: "Link" })).toBeTruthy();
  });

  it("says when a table has no rows", () => {
    const table = show({ type: "table", title: "Empty", columns: [{ label: "A" }], rows: [] });
    expect(within(table).getByText("No rows.")).toBeTruthy();
  });
});
