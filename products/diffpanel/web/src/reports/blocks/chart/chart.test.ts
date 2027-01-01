import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import { validateReviewRequest, type ReportBlock, type ReportLink, type ReviewReportItem } from "diffpanel";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";
import { loadBarLayout, needsBarLayout } from "./bar-layout";
import { chartText, extent, fmt, graphLayout, stackTotals, timelineAt, timelineTicks, type ChartBlock, type ChartOf } from "./model";

// These tests are about what stands around the drawing. drawn-chart.test.ts holds what ChartFn is given.
vi.mock("chartfn/echarts", () => ({ fittingHeight: () => undefined, echartsAdapter: {}, chartFn: () => ({ render: () => ({ ok: true, result: { update() {}, dispose() {} } }) }) }));
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
// The page has it before it shows a report with a bar chart.
beforeAll(async () => { await loadBarLayout(); });

const graphLayers = (chart: ChartOf<"graph">) => graphLayout(chart).layers;

// Synthetic charts only: the repository is public.

function report(blocks: ReportBlock[]): ReviewReportItem {
  return { id: "weekly", type: "report", title: "Sample report", summary: "A synthetic report.", report: { source: "sample-routine", blocks } };
}
const OTHER: ReviewReportItem = { ...report([{ type: "text", id: "top", text: "Other." }]), id: "other", title: "Other report" };

function show(chart: ChartBlock, options: { mode?: "app" | "export"; navigate?: (link: ReportLink, from: string) => void } = {}) {
  const item = report([chart]);
  // Every fixture must be a valid report, so the charts draw what the schema lets through.
  const validation = validateReviewRequest({
    schema: "diffpanel.review/1", reviewId: "sample", revision: 1, title: "Sample", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [], items: [item, OTHER],
  });
  expect(validation.valid, JSON.stringify(validation)).toBe(true);
  const { container } = render(ReportDetail, { item, items: [item, OTHER], mode: options.mode ?? "app", navigate: options.navigate });
  return container.querySelector<HTMLElement>('[data-block="chart"]')!;
}

const BAR: ChartOf<"bar"> = {
  type: "chart", kind: "bar", id: "merged", title: "Merged per repo", unit: "PRs", series: [
    { label: "alpha", value: 12, prev: 8, link: { to: "other" } },
    { label: "beta", value: 3, tone: "warn", link: { url: "https://example.com/beta" } },
    { label: "gamma", value: 0, prev: 5 },
  ],
};
const LINE: ChartOf<"line"> = {
  type: "chart", kind: "line", title: "Open reviews", x: ["Mon", "Tue", "Wed"],
  series: [{ label: "open", values: [4, 7, 2] }, { label: "stale", values: [1, 0, 3], tone: "danger" }],
};
const STACKED: ChartOf<"stacked"> = {
  type: "chart", kind: "stacked", title: "Runs by result", categories: ["W1", "W2"],
  series: [{ label: "passed", values: [5, 6], tone: "ok" }, { label: "failed", values: [2, 0], tone: "danger" }],
};
const AREA: ChartOf<"area"> = { type: "chart", kind: "area", title: "Test coverage", unit: "%", max: 100, x: ["v1", "v2"], series: [{ label: "Lines", values: [71, 84.5] }] };
const PIE: ChartOf<"pie"> = {
  type: "chart", kind: "pie", title: "Merged by type", unit: "PRs", series: [{ label: "features", value: 11, link: { to: "other" } }, { label: "none", value: 0 }],
};
const DONUT: ChartOf<"donut"> = { type: "chart", kind: "donut", title: "Time by work", series: [{ label: "repairs", value: 1234.5, link: { url: "https://example.com/repairs" } }] };
const SCATTER: ChartOf<"scatter"> = {
  type: "chart", kind: "scatter", title: "Size and time", xLabel: "Lines", series: [
    { label: "merged", points: [{ x: 40, y: 2, label: "Fix login", link: { to: "other" } }, { x: 310, y: 9 }] },
    { label: "open", points: [{ x: 5, y: 0.25, link: { url: "https://example.com/open" } }] },
  ],
};
const COMBINED: ChartOf<"combined"> = {
  type: "chart", kind: "combined", title: "Opened and merged", unit: "PRs", x: ["W1", "W2"],
  series: [{ label: "opened", as: "bar", values: [12, 9] }, { label: "merged", as: "line", values: [10, 11] }],
};
const TIMELINE: ChartOf<"timeline"> = {
  type: "chart", kind: "timeline", title: "Today's runs", day: "Mon 14 Dec", from: "06:30", to: "10:00", rows: [
    { label: "sample-sync", time: "07:00", status: "success" },
    { label: "sample-audit", time: "08:15", status: "failed", link: { to: "other", at: "top" } },
    { label: "sample-digest", time: "09:30", status: "held" },
    { label: "sample-index", time: "09:45", status: "partial" },
  ],
};
const GRAPH: ChartOf<"graph"> = {
  type: "chart", kind: "graph", title: "Plan", nodes: [
    { id: "a", label: "Start" }, { id: "b", label: "Build", sub: "step two", tone: "warn" },
    { id: "c", label: "Check", link: { to: "other" } }, { id: "d", label: "Ship" },
  ],
  edges: [{ from: "a", to: "b" }, { from: "a", to: "c" }, { from: "b", to: "d" }, { from: "c", to: "d" }],
};

afterEach(cleanup);

describe("each chart kind", () => {
  it("carries its kind and its anchor", () => {
    const chart = show(BAR);
    expect(chart.dataset.chart).toBe("bar");
    expect(chart.id).toBe("r-weekly--merged");
  });

  it("finds a long series' range without spreading it into a call", () => {
    const values = Array.from({ length: 300_000 }, (_, index) => index - 1000);
    expect(extent(values)).toEqual({ min: -1000, max: 298_999 });
  });

  it("keeps the significant digits of small values", () => {
    expect([fmt(0.0004), fmt(0.125), fmt(1234.5), fmt(0)]).toEqual(["0.0004", "0.125", "1,234.5", "0"]);
  });

  it("adds up each category's series, with its sign", () => {
    expect(stackTotals(STACKED)).toEqual([7, 6]);
    const signed: ChartOf<"stacked"> = {
      type: "chart", kind: "stacked", title: "Net change", categories: ["W1"], series: [{ label: "added", values: [10] }, { label: "removed", values: [-8] }],
    };
    expect(chartText(signed)).toEqual(["W1: 2 in all (added 10, removed -8)", "Sum of added: 10", "Sum of removed: -8"]);
  });

  it("puts each run on the day's timeline by time and status", () => {
    const chart = show(TIMELINE);
    expect(chart.textContent).toContain("Mon 14 Dec");
    const runs = [...chart.querySelectorAll<HTMLElement>(".run")];
    expect(runs.map((run) => [...run.classList].find((name) => name.startsWith("s-")))).toEqual(["s-success", "s-failed", "s-held", "s-partial"]);
    expect(runs.map((run) => run.querySelector<HTMLElement>(".at")!.style.left)).toEqual(
      ["07:00", "08:15", "09:30", "09:45"].map((time) => `${timelineAt(TIMELINE, time)}%`),
    );
    expect(runs.map((run) => run.querySelector(".time")!.textContent)).toEqual(["07:00", "08:15 failed", "09:30 didn't run", "09:45 partial run"]);
    expect(timelineTicks(TIMELINE).map((tick) => tick.label)).toEqual(["07:00", "08:00", "09:00", "10:00"]);
    expect(timelineAt(TIMELINE, "06:30")).toBe(0);
    expect(timelineAt(TIMELINE, "11:00")).toBe(100);
  });

  it("runs a timeline whose end is at or before its start past midnight", () => {
    const night: ChartOf<"timeline"> = { ...TIMELINE, from: "22:00", to: "02:00", rows: [{ label: "late", time: "23:00", status: "success" }, { label: "early", time: "01:00", status: "failed" }] };
    expect([timelineAt(night, "23:00"), timelineAt(night, "01:00")]).toEqual([25, 75]);
    expect(timelineTicks(night).map((tick) => tick.label)).toEqual(["22:00", "23:00", "00:00", "01:00", "02:00"]);
    const day: ChartOf<"timeline"> = { ...TIMELINE, from: "06:00", to: "06:00" };
    expect(timelineAt(day, "18:00")).toBe(50);
  });

  it("labels a run outside the window instead of placing it at a time it did not run", () => {
    const late: ChartOf<"timeline"> = { ...TIMELINE, rows: [{ label: "late", time: "15:00", status: "success" }, { label: "on time", time: "10:00", status: "success" }] };
    const chart = show(late);
    const runs = [...chart.querySelectorAll<HTMLElement>(".run")];
    expect(runs.map((run) => run.classList.contains("outside"))).toEqual([true, false]);
    expect(runs[0]!.querySelector(".time")!.textContent).toBe("15:00 · outside the window");
    // At the right end the label sits left of the pin, inside the frame.
    expect(runs.map((run) => run.querySelector(".at")!.classList.contains("flip"))).toEqual([true, true]);
    expect(show(TIMELINE).querySelector(".run .at")!.classList.contains("flip")).toBe(false);
    expect(chartText(late)).toEqual(["late: ran at 15:00, outside the window", "on time: ran at 10:00"]);
  });

  it("lets a keyboard reach and scroll the chart's frame", () => {
    const frame = show(GRAPH).querySelector<HTMLElement>(".frame")!;
    expect(frame.getAttribute("tabindex")).toBe("0");
    expect(frame.getAttribute("aria-label")).toBe("Plan (chart)");
  });

  it("keeps a long timeline's axis to a few labels", () => {
    const long: ChartOf<"timeline"> = { ...TIMELINE, from: "06:00", to: "22:00" };
    expect(timelineTicks(long).map((tick) => tick.label)).toEqual(["06:00", "09:00", "12:00", "15:00", "18:00", "21:00"]);
    const short: ChartOf<"timeline"> = { ...TIMELINE, from: "09:10", to: "09:50", rows: [{ label: "run", time: "09:30", status: "success" }] };
    expect(timelineTicks(short)).toEqual([{ label: "09:10", at: 0 }, { label: "09:50", at: 100 }]);
  });

  it("lays a graph out in layers by depth from its roots, with every edge drawn", () => {
    const chart = show(GRAPH);
    expect(graphLayers(GRAPH)).toEqual([["a"], ["b", "c"], ["d"]]);
    const left = (id: string) => chart.querySelector<HTMLElement>(`[data-node="${id}"]`)!.style.left;
    expect([left("a"), left("b"), left("c"), left("d")]).toEqual(["0px", "224px", "224px", "448px"]);
    expect([...chart.querySelectorAll("[data-edge]")].map((path) => path.getAttribute("data-edge"))).toEqual(["a>b", "a>c", "b>d", "c>d"]);
    expect(chart.querySelector('[data-node="b"]')!.textContent).toContain("step two");
  });

  it("places a node one layer past its deepest predecessor, so a skip edge still points forward", () => {
    const skip: ChartOf<"graph"> = { ...GRAPH, edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "a", to: "c" }, { from: "c", to: "d" }, { from: "a", to: "d" }] };
    expect(graphLayers(skip)).toEqual([["a"], ["b"], ["c"], ["d"]]);
    // Edges past the next column arc above the nodes, which move down to make room.
    const chart = show(skip);
    expect(chart.querySelector('[data-node="a"]')!.getAttribute("style")).toContain("top: 32px");
    // Out through the gaps and along a lane above every node; each such edge has its own lane and gap tracks.
    const path = (edge: string) => chart.querySelector(`[data-edge="${edge}"]`)!.getAttribute("d")!;
    expect(path("a>c")).toBe("M178,53 L182,53 Q186,53 186,49 L186,12 Q186,8 190,8 L436,8 Q440,8 440,12 L440,49 Q440,53 444,53 L448,53");
    expect(path("a>d")).toBe("M178,53 L187,53 Q191,53 191,49 L191,20 Q191,16 195,16 L655,16 Q659,16 659,20 L659,49 Q659,53 663,53 L672,53");
    expect(chart.querySelector('[data-node="b"]')!.getAttribute("title")).toBe("Build: step two");
    expect(chart.querySelector('[data-edge="a>b"]')!.getAttribute("d")).toBe("M178,53 C201,53 201,53 224,53");
  });

  it("draws a graph with a cycle without hanging, the back edge as-is", () => {
    const cyclic: ChartOf<"graph"> = {
      ...GRAPH, edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "b" }, { from: "c", to: "a" }, { from: "d", to: "d" }],
    };
    // No node but d (whose only incoming edge is its own) is a root; the walk still starts from a and lays the cycle out.
    expect(graphLayers(cyclic)).toEqual([["a", "d"], ["b"], ["c"]]);
    expect([...graphLayout(cyclic).back].sort()).toEqual([2, 3, 4]);
    const loop = show(cyclic);
    expect(loop.querySelector('[data-edge="d>d"]')!.getAttribute("marker-end")).toMatch(/^url\(#.+-head\)$/);
    const rooted: ChartOf<"graph"> = { ...GRAPH, edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "b" }, { from: "c", to: "d" }] };
    expect(graphLayers(rooted)).toEqual([["a"], ["b"], ["c"], ["d"]]);
    const chart = show(rooted);
    expect(chart.querySelectorAll("[data-edge]")).toHaveLength(4);
    // The back edge leaves c from below and comes into b from below.
    expect(chart.querySelector('[data-edge="c>b"]')!.getAttribute("d")).toBe("M537,42 C537,70 325,70 325,42");
  });

  it("says so when a chart has nothing to draw", () => {
    const chart = show({ type: "chart", kind: "bar", title: "Nothing yet", series: [] });
    expect(chart.textContent).toContain("No data.");
    expect(chart.querySelector(".frame")!.children).toHaveLength(1);
  });

  it.each([
    { type: "chart", kind: "line", title: "No points", x: [], series: [{ label: "open", values: [] }] },
    { type: "chart", kind: "stacked", title: "No series", categories: ["W1"], series: [] },
    { type: "chart", kind: "area", title: "No points", x: [], series: [{ label: "open", values: [] }] },
    { type: "chart", kind: "combined", title: "No series", x: ["W1"], series: [] },
    { type: "chart", kind: "pie", title: "No slices", series: [] },
    { type: "chart", kind: "donut", title: "No slices", series: [] },
    { type: "chart", kind: "scatter", title: "No points", series: [{ label: "a", points: [] }] },
  ] as ChartBlock[])("shows no data for a $kind chart without values", (block) => {
    const chart = show(block);
    expect(chart.textContent).toContain("No data.");
    expect(chartText(block)).toEqual([]);
  });
});

it("asks for the bar layout only for a bar chart, also inside a section or columns", () => {
  const columns = (block: ChartBlock): ReportBlock => ({ type: "columns", blocks: [{ type: "text", text: "Beside." }, block] });
  for (const wrap of [(block: ChartBlock): ReportBlock => block, columns, (block: ChartBlock): ReportBlock => ({ type: "section", id: "part", title: "Part", blocks: [columns(block)] })]) {
    expect([BAR, LINE, PIE, GRAPH].map((block) => needsBarLayout([wrap(block)]))).toEqual([true, false, false, false]);
  }
});

describe("links on marks", () => {
  it("makes each linked mark a link to its target and follows in-report links in place", () => {
    const navigate = vi.fn();
    for (const [block, hrefs] of [
      [BAR, ["#r-other", "https://example.com/beta"]],
      [PIE, ["#r-other"]],
      [DONUT, ["https://example.com/repairs"]],
      [SCATTER, ["#r-other", "https://example.com/open"]],
    ] as [ChartBlock, string[]][]) {
      navigate.mockClear();
      const chart = show(block, { navigate });
      // The folded values have the same ones, also before the chart is drawn.
      expect(within(chart.querySelector("details")!).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(hrefs);
      const links = within(within(chart).getByRole("list", { name: "Links in the chart" })).getAllByRole("link");
      expect(links.map((link) => link.getAttribute("href"))).toEqual(hrefs);
      for (const link of links) {
        const outer = link.getAttribute("href")!.startsWith("https:");
        expect([link.getAttribute("target"), link.getAttribute("rel")]).toEqual(outer ? ["_blank", "noopener noreferrer"] : [null, null]);
        if (outer) continue;
        fireEvent.click(link);
        expect(navigate).toHaveBeenCalledWith({ to: "other" }, "weekly");
      }
      cleanup();
    }
    expect(within(show(LINE)).queryAllByRole("link")).toEqual([]);
    cleanup();

    const timeline = show(TIMELINE, { mode: "export" });
    expect(within(timeline).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["#r-other--top"]);
    cleanup();

    const graph = show(GRAPH);
    const node = within(graph).getByRole("link");
    expect(node.getAttribute("href")).toBe("#r-other");
    expect(node.textContent).toContain("Check");
  });
});

describe("accessibility", () => {
  it.each([BAR, LINE, STACKED, AREA, PIE, DONUT, SCATTER, COMBINED] as ChartBlock[])("gives the $kind chart a title and its values in a folded list for everyone", (block) => {
    const chart = show(block);
    expect(document.getElementById(chart.getAttribute("aria-labelledby")!)!.textContent).toBe(block.title);
    expect(within(chart).getByRole("img", { name: block.title }).className).toContain("canvas");
    const details = chart.querySelector("details")!;
    expect([details.open, details.querySelector("summary")!.textContent]).toEqual([false, "Values"]);
    expect([...details.querySelectorAll("li")].map((li) => li.textContent)).toEqual(chartText(block));
    expect(chart.querySelector("[hidden]")).toBeNull();
    expect(chart.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each([TIMELINE, GRAPH] as ChartBlock[])("gives the $kind chart a title and a text alternative listing its values", (block) => {
    const chart = show(block);
    const title = document.getElementById(chart.getAttribute("aria-labelledby")!)!;
    expect(title.textContent).toBe(block.title);
    const values = document.getElementById(chart.getAttribute("aria-describedby")!)!;
    expect(values.hidden).toBe(true);
    expect([...values.querySelectorAll("li")].map((li) => li.textContent)).toEqual(chartText(block));
  });

  it("lists each kind's values in words", () => {
    expect(chartText(BAR)).toEqual(["alpha: 12 PRs, previously 8 PRs", "beta: 3 PRs", "gamma: 0 PRs, previously 5 PRs"]);
    expect(chartText(LINE)).toEqual(["open: Mon 4, Tue 7, Wed 2", "stale: Mon 1, Tue 0, Wed 3"]);
    expect(chartText(STACKED)).toEqual(["W1: 7 in all (passed 5, failed 2)", "W2: 6 in all (passed 6, failed 0)", "Sum of passed: 11", "Sum of failed: 2"]);
    expect(chartText({ ...LINE, unit: "PRs", series: LINE.series.slice(0, 1) })).toEqual(["open: Mon 4 PRs, Tue 7 PRs, Wed 2 PRs"]);
    expect(chartText({ ...STACKED, unit: "runs", categories: ["W1"], series: [{ label: "passed", values: [5] }] })).toEqual(["W1: 5 runs in all (passed 5 runs)", "Sum of passed: 5 runs"]);
    expect(chartText(AREA)).toEqual(["Scale ends at 100 %", "Lines: v1 71 %, v2 84.5 %"]);
    expect(chartText({ ...SCATTER, series: [...SCATTER.series.slice(1), { label: "closed", points: [] }] })).toEqual(["open: Lines 5, y 0.25", "closed: no points"]);
    expect(chartText(PIE)).toEqual(["features: 11 PRs", "none: 0 PRs"]);
    expect(chartText(DONUT)).toEqual(["repairs: 1,234.5"]);
    expect(chartText(SCATTER)).toEqual(["merged, Fix login: Lines 40, y 2", "merged: Lines 310, y 9", "open: Lines 5, y 0.25"]);
    expect(chartText(COMBINED)).toEqual(["opened: W1 12 PRs, W2 9 PRs", "merged: W1 10 PRs, W2 11 PRs"]);
    expect(chartText(TIMELINE)).toEqual([
      "sample-sync: ran at 07:00", "sample-audit: failed at 08:15", "sample-digest: didn't run at 09:30", "sample-index: partial run at 09:45",
    ]);
    expect(chartText(GRAPH)).toEqual([
      "Start, layer 1, leads to Build, Check", "Build (step two), layer 2, leads to Ship", "Check, layer 2, leads to Ship", "Ship, layer 3",
    ]);
  });
});
