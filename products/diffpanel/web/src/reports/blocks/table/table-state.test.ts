import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import type { ReportBlock, ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";
import { tableKey, type TableBlock } from "./model";

// What a table keeps of the reader's filter and sort when a revision arrives. Synthetic tables only.

const UNNAMED: TableBlock = {
  type: "table", title: "Sample fruit", filter: true,
  columns: [{ label: "Name", sort: "text" }, { label: "Count", sort: "number" }],
  rows: [{ cells: ["pear", "2"] }, { cells: ["apple", "3"] }, { cells: ["plum", "1"] }],
};
const FRUIT: TableBlock = { ...UNNAMED, id: "fruit" };
const OTHER_ROWS: TableBlock["rows"] = [{ cells: ["spoon", "5"] }, { cells: ["fork", "9"] }, { cells: ["plate", "7"] }];

function report(blocks: ReportBlock[]): ReviewReportItem {
  return { id: "sample", type: "report", title: "Sample report", summary: "A synthetic report.", report: { source: "sample-routine", blocks } };
}

/** Draws a table, and later revisions of the report with another table in the same place. */
function draw(first: TableBlock) {
  const item = report([first]);
  const view = render(ReportDetail, { item, items: [item] });
  const table = () => view.container.querySelector<HTMLElement>('[data-block="table"]')!;
  return {
    revise: async (next: TableBlock) => {
      const revised = report([next]);
      await view.rerender({ item: revised, items: [revised] });
    },
    filter: (value: string) => fireEvent.input(within(table()).getByRole("searchbox"), { target: { value } }),
    sortBy: (name: string) => fireEvent.click(within(table()).getByRole("button", { name: new RegExp(`^${name}`) })),
    sortByColumn: (index: number) => fireEvent.click(within(table()).getAllByRole("button")[index]!),
    query: () => within(table()).getByRole<HTMLInputElement>("searchbox").value,
    sorted: () => table().querySelector("th[aria-sort]")?.getAttribute("aria-sort") ?? null,
    /** The first cell of each visible row, in display order. */
    names: () => [...table().querySelectorAll<HTMLTableRowElement>("tbody tr:not([hidden]):not([data-empty])")].map((row) => row.cells[0]!.textContent!.trim()),
  };
}

afterEach(cleanup);

describe("table state across revisions", () => {
  it.each<[string, TableBlock, TableBlock]>([
    ["another id", FRUIT, { ...FRUIT, id: "kitchen", rows: OTHER_ROWS }],
    ["another title and no id", UNNAMED, { ...UNNAMED, title: "Sample kitchen", rows: OTHER_ROWS }],
    ["another column label and no id", UNNAMED, { ...UNNAMED, columns: [{ label: "Name", sort: "text" }, { label: "Stock", sort: "number" }], rows: OTHER_ROWS }],
  ])("starts a table with %s without a filter or a sort", async (_case, before, after) => {
    const page = draw(before);
    await page.filter("p");
    await page.sortBy("Name");
    expect(page.names()).toEqual(["apple", "pear", "plum"]);
    await page.revise(after);
    expect(page.query()).toBe("");
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["spoon", "fork", "plate"]);
  });

  it.each<[string, TableBlock, Partial<TableBlock>]>([
    ["with an id, also under a new title", FRUIT, { title: "Sample fruit, week 2" }],
    ["without an id", UNNAMED, {}],
  ])("keeps the filter and the sort of the same table %s", async (_case, table, change) => {
    const page = draw(table);
    await page.filter("pl");
    await page.sortBy("Name");
    expect(page.names()).toEqual(["apple", "plum"]);
    await page.revise({ ...table, ...change, note: "One more row.", rows: [...table.rows, { cells: ["maple", "4"] }] });
    expect(page.query()).toBe("pl");
    expect(page.sorted()).toBe("ascending");
    expect(page.names()).toEqual(["apple", "maple", "plum"]);
  });

  it("does not bring back a sort that a revision ended", async () => {
    const page = draw(FRUIT);
    await page.sortBy("Name");
    expect(page.names()).toEqual(["apple", "pear", "plum"]);
    await page.revise({ ...FRUIT, columns: [{ label: "Name" }, FRUIT.columns[1]!] });
    await page.revise(FRUIT);
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["pear", "apple", "plum"]);
    await page.sortBy("Name");
    expect(page.names()).toEqual(["apple", "pear", "plum"]);
  });

  it.each<[string, TableBlock]>([
    ["removes the sorted column", { ...FRUIT, columns: [FRUIT.columns[1]!], rows: [{ cells: ["2"] }, { cells: ["3"] }, { cells: ["1"] }] }],
    ["puts a column before the sorted one", { ...FRUIT, columns: [{ label: "Count", sort: "number" }, { label: "Name", sort: "text" }], rows: [{ cells: ["2", "pear"] }, { cells: ["3", "apple"] }, { cells: ["1", "plum"] }] }],
  ])("does not hand the sort to another column when a revision %s", async (_case, next) => {
    const page = draw(FRUIT);
    await page.sortBy("Name");
    await page.revise(next);
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["2", "3", "1"]);
    await page.revise(FRUIT);
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["pear", "apple", "plum"]);
    await page.sortBy("Count");
    expect(page.sorted()).toBe("descending");
    expect(page.names()).toEqual(["apple", "pear", "plum"]);
  });

  it.each(["text", "number"] as const)("clears the sort when a %s column with the same label takes its place", async (sort) => {
    const before: TableBlock = {
      ...FRUIT,
      columns: [{ label: "Value", sort: "text" }, { label: "Value", sort }],
      rows: [{ cells: ["pear", "20"] }, { cells: ["apple", "3"] }],
    };
    const page = draw(before);
    await page.sortByColumn(0);
    expect(page.names()).toEqual(["apple", "pear"]);

    await page.revise({ ...before, rows: [...before.rows, { cells: ["banana", "8"] }] });
    expect(page.sorted()).toBe("ascending");
    expect(page.names()).toEqual(["apple", "banana", "pear"]);

    await page.revise({ ...before, columns: [before.columns[1]!], rows: [{ cells: ["20"] }, { cells: ["3"] }] });
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["20", "3"]);
    await page.revise(before);
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["pear", "apple"]);
  });

  it("ends the sort when an inserted column shifts both columns with the same label", async () => {
    const before: TableBlock = {
      ...FRUIT,
      columns: [{ label: "Value", sort: "text" }, { label: "Value", sort: "text" }],
      rows: [{ cells: ["pear", "z"] }, { cells: ["apple", "a"] }],
    };
    const page = draw(before);
    await page.sortByColumn(1);
    expect(page.names()).toEqual(["apple", "pear"]);

    await page.revise({
      ...before,
      columns: [{ label: "Source" }, ...before.columns],
      rows: [{ cells: ["First", "pear", "z"] }, { cells: ["Second", "apple", "a"] }],
    });
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["First", "Second"]);
    await page.revise(before);
    expect(page.sorted()).toBeNull();
    expect(page.names()).toEqual(["pear", "apple"]);
  });

  it("keeps the sort when another column with the same label gains the same sort type", async () => {
    const before: TableBlock = {
      ...FRUIT,
      columns: [{ label: "Value", sort: "text" }, { label: "Value" }],
      rows: [{ cells: ["pear", "z"] }, { cells: ["apple", "a"] }],
    };
    const page = draw(before);
    await page.sortByColumn(0);
    expect(page.names()).toEqual(["apple", "pear"]);

    await page.revise({ ...before, columns: [{ label: "Value", sort: "text" }, { label: "Value", sort: "text" }] });
    expect(page.sorted()).toBe("ascending");
    expect(page.names()).toEqual(["apple", "pear"]);
  });

  it("tells an id from a title, and one label from two", () => {
    expect(tableKey({ ...FRUIT, title: "Renamed" })).toBe(tableKey(FRUIT));
    expect(tableKey(UNNAMED)).not.toBe(tableKey(FRUIT));
    const labels = (...names: string[]) => tableKey({ ...UNNAMED, columns: names.map((label) => ({ label })) });
    expect(labels("a", "b")).not.toBe(labels("a,b"));
  });
});
