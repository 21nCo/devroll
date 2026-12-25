import { JSDOM } from "jsdom";
import { reportLinks, validateReviewRequest, type ReportBlock, type ReviewDecisions, type ReviewReportItem, type ReviewRequest } from "diffpanel";
import { describe, expect, it, vi } from "vitest";
import { sortRows, type TableBlock } from "../reports/blocks/table/model";
import { anchorId } from "../reports/model";
import { exportScope, linkedElsewhere } from "./model";
import { renderExport } from "./render";

// Rare IDs, sort keys and links in an export. Synthetic data only: the repository is public.
const EXPORTED_AT = "2026-12-20T09:21:00Z";

// `reportLinks` is core's own, wrapped so one test can check that the export asks it.
vi.mock("diffpanel", async (importOriginal) => {
  const core = await importOriginal<typeof import("diffpanel")>();
  return { ...core, reportLinks: vi.fn(core.reportLinks) };
});

const report = (id: string, blocks: ReportBlock[] = [], glance?: object) =>
  ({ id, type: "report", title: `Report ${JSON.stringify(id)}`, summary: "s", report: { source: "sample", blocks, ...(glance && { glance }) } });

const decision = (id: string) => ({
  id, group: "decide", title: `Title ${id}`, summary: `Summary ${id}`, proposal: `Proposal ${id}`,
  actions: [{ id: "yes", kind: "accept", label: `Yes ${id}`, outcome: "Done." }, { id: "no", kind: "reject", label: "No", outcome: "Nothing." }],
  recommended: "yes", recommendationReason: `Reason ${id}`, comment: { requiredFor: [] }, basis: [],
});

function requestOf(items: object[]): ReviewRequest {
  const result = validateReviewRequest({
    schema: "diffpanel.review/1", reviewId: "sample-edges", revision: 1, title: "Edges", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [{ id: "decide", title: "Decide" }], items,
  });
  if (!result.valid) throw new Error(JSON.stringify(result.errors));
  return result.request;
}

const undecided = (open: string[] = []): ReviewDecisions => ({
  schema: "diffpanel.decisions/1", reviewId: "sample-edges", revision: 1, snapshot: "0".repeat(64), state: "open", submittedAt: null,
  decisions: [], open, stale: [], summary: "No decisions.",
});

/** The page as a browser reads the saved file: written as UTF-8, then parsed, with its script run. */
function saved(request: ReviewRequest) {
  const { html } = renderExport({ request, decisions: undecided(), exportedAt: EXPORTED_AT });
  return new JSDOM(Buffer.from(html, "utf8").toString("utf8"), {
    url: "file:///export.html",
    runScripts: "dangerously",
    beforeParse(window) {
      window.Element.prototype.scrollIntoView = () => {};
    },
  }).window;
}

describe("IDs that HTML cannot carry", () => {
  it.each([
    ["a carriage return", ["day\rone", "day\none"]],
    ["an unpaired surrogate", ["day\ud800", "day\ud801", "day\udc00"]],
    ["a NUL", ["day\0one", "day\ufffdone", "dayone"]],
  ])("reaches each report of its own from the contents when an ID holds %s", (_name, ids) => {
    const { document } = saved(requestOf(ids.map((id) => report(id))));
    const reached = ids.map((id) => {
      const link = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')].find((entry) => entry.textContent === `Report ${JSON.stringify(id)}`)!;
      return document.getElementById(decodeURIComponent(link.getAttribute("href")!.slice(1)));
    });
    expect(reached.map((target) => target?.querySelector("h1, h2")?.textContent)).toEqual(ids.map((id) => `Report ${JSON.stringify(id)}`));
    expect(new Set(reached).size).toBe(ids.length);
  });

  it("gives IDs that differ only in such a character, or spell its escape, their own ASCII anchor", () => {
    const ids = ["a\rb", "a\nb", "a~2b", "a~02b", "a\ud800b", "a\ud801b", "a\udc00b", "a~3d800b", "a\ufffdb", "a\0b", "a~30000b"];
    const anchors = ids.map((id) => anchorId(id));
    expect(new Set(anchors).size).toBe(ids.length);
    expect(anchorId("a\rb", "c\ud800")).toBe("r-a~2b--c~3d800");
    expect(anchorId("a\0b")).toBe("r-a~30000b");
  });

  it("leaves every other ID as it was", () => {
    expect(anchorId("weekly-pulse", "row-site")).toBe("r-weekly-pulse--row-site");
    expect(anchorId("-a--b~c-", "x y")).toBe("r-~1a~1~1b~0c~1--x y");
    expect(anchorId("é😀\n#%")).toBe("r-é😀\n#%");
  });
});

describe("text sort keys", () => {
  const block: TableBlock = {
    type: "table", id: "keys", title: "Keys", columns: [{ label: "Key", sort: "text" }],
    rows: [
      { id: "cr", cells: ["a\rb"] }, { id: "lf", cells: ["a\nb"] }, { id: "blank", cells: ["\r"] },
      { id: "spelled", cells: ["a\\rb"] }, { id: "slash", cells: ["a\\b"] }, { id: "slashes", cells: ["a\\\\b"] },
    ],
  };

  it.each(["asc", "desc"] as const)("sort %s in the export as in the app when they hold a carriage return or a backslash", (dir) => {
    const { document } = saved(requestOf([report("main", [block])]));
    const button = document.querySelector<HTMLButtonElement>("[data-sort-col]")!;
    button.click();
    if (dir === "desc") button.click();
    const shown = [...document.querySelectorAll("[data-table] tbody tr[id]")].map((row) => row.id);
    expect(shown).toEqual(sortRows(block, { column: 0, dir }).map((row) => anchorId("main", row.id)));
    // The two keys differ, so turning the order round must turn them round too.
    expect(shown.indexOf("r-main--lf") < shown.indexOf("r-main--cr")).toBe(dir === "asc");
  });

  it.each([
    ["lone surrogates", ["k\ud803", "k\ud801", "k\udc01", "k\ud802", "k\ufffd"]],
    ["a NUL", ["k\0b", "k\ufffda", "ka", "kc"]],
    ["the spelling of an escape", ["k\\u000d", "k\r", "k\\", "k\\ud801", "k\ud801"]],
  ])("sort in the export as in the app when they hold %s", (_name, keys) => {
    const table: TableBlock = { ...block, rows: keys.map((key, index) => ({ id: `row-${index}`, cells: [key] })) };
    const { document } = saved(requestOf([report("main", [table])]));
    const button = document.querySelector<HTMLButtonElement>("[data-sort-col]")!;
    for (const dir of ["asc", "desc"] as const) {
      button.click();
      const shown = [...document.querySelectorAll("[data-table] tbody tr[id]")].map((row) => row.id);
      expect(shown).toEqual(sortRows(table, { column: 0, dir }).map((row) => anchorId("main", row.id)));
    }
  });
});

describe("one report's source file", () => {
  it("holds what the page shows of each decision, and nothing of the others", () => {
    const request = requestOf([
      report("main", [{ type: "decision", item: "one" }, { type: "section", id: "more", title: "More", blocks: [{ type: "decision", item: "two" }] }, { type: "text", text: "See [it](r:other)." }]),
      decision("one"), decision("two"), decision("other"),
    ]);
    const { json } = renderExport({ request, decisions: undecided(["one", "two", "other"]), reportId: "main", exportedAt: EXPORTED_AT });
    expect(JSON.parse(json).decisions.items).toEqual(["one", "two"].map((id) => ({
      id, title: `Title ${id}`, summary: `Summary ${id}`, recommended: "yes", recommendedLabel: `Yes ${id}`, recommendationReason: `Reason ${id}`,
    })));
    for (const hidden of ["Summary other", "Reason other", "Proposal"]) expect(json).not.toContain(hidden);
  });

  it("holds the recommendation of a decided one too, beside its record", () => {
    const request = requestOf([report("main", [{ type: "decision", item: "one" }]), decision("one")]);
    const record: ReviewDecisions["decisions"][number] = {
      itemId: "one", actionId: "no", kind: "reject", label: "No", outcome: "Nothing.",
      comment: "Not now.", decidedAt: EXPORTED_AT, via: "item", basis: "current",
    };
    const { json } = renderExport({ request, decisions: { ...undecided(), decisions: [record] }, reportId: "main", exportedAt: EXPORTED_AT });
    expect(JSON.parse(json).decisions).toMatchObject({ items: [{ id: "one", recommendedLabel: "Yes one", recommendationReason: "Reason one" }], decided: [record] });
  });
});

describe("the items a file does not hold", () => {
  it("names the target of every kind of link, block by block, a line's own link before those in its text", () => {
    const names = ["glance", "text", "stat", "line-one", "line-one-text", "line-two", "check", "check-text", "row", "bar", "time", "node", "card", "nested"];
    const to = (name: string) => ({ link: { to: name } });
    const item = report("main", [
      { type: "text", text: "See [it](r:text) and [itself](r:main)." },
      { type: "stats", items: [{ label: "l", value: "1", ...to("stat") }] },
      { type: "list", style: "bullets", items: [{ text: "[one](r:line-one-text)", ...to("line-one") }, { text: "two", ...to("line-two") }] },
      { type: "checklist", title: "c", items: [{ text: "[c](r:check-text)", done: true, ...to("check") }] },
      { type: "table", title: "t", columns: [{ label: "A" }], rows: [{ cells: ["x"], ...to("row") }] },
      { type: "chart", kind: "bar", title: "b", series: [{ label: "x", value: 1, ...to("bar") }] },
      { type: "chart", kind: "timeline", title: "t", from: "08:00", to: "09:00", rows: [{ label: "x", time: "08:30", status: "success", ...to("time") }] },
      { type: "chart", kind: "graph", title: "g", nodes: [{ id: "n", label: "n", ...to("node") }], edges: [] },
      { type: "report", to: "card" },
      { type: "decision", item: "choose" },
      { type: "columns", blocks: [{ type: "section", id: "s", title: "s", blocks: [{ type: "text", text: "[n](r:nested) [out](https://example.test/x)" }] }] },
    ], { label: "g", value: "1", ...to("glance") });
    const request = requestOf([item, ...names.map((name) => report(name)), decision("choose")]);
    const main = request.items[0] as ReviewReportItem;
    expect(linkedElsewhere(main, exportScope({ request, reportId: "main" }))).toEqual([...names.slice(0, -1), "choose", "nested"]);
  });

  it("come from core's link walk, not from one of the export's own", () => {
    const request = requestOf([report("main", [{ type: "text", text: "See [it](r:other)." }]), report("other")]);
    const main = request.items[0] as ReviewReportItem;
    vi.mocked(reportLinks).mockReturnValueOnce([{ to: "from-core" }]);
    expect(linkedElsewhere(main, exportScope({ request, reportId: "main" }))).toEqual(["from-core"]);
    expect(reportLinks).toHaveBeenLastCalledWith(main.report);
  });
});
