import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import { validateReviewRequest, type ReportBlock, type ReportLink, type ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReportDetail from "../../ReportDetail.svelte";
import { chartText, graphLayers, lineRange, stackTotals, timelineAt, timelineTicks, type ChartBlock, type ChartOf } from "./model";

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
  it("draws bars with their values and previous values on one scale", () => {
    const chart = show(BAR);
    expect(chart.dataset.chart).toBe("bar");
    expect(chart.id).toBe("r-weekly--merged");
    const rows = [...chart.querySelectorAll<HTMLElement>(".bar")];
    expect(rows.map((row) => row.querySelector(".value")!.textContent)).toEqual(["12 PRs · was 8", "3 PRs", "0 PRs · was 5"]);
    const fills = rows.map((row) => row.querySelector(".fill")!.getAttribute("width"));
    expect(fills).toEqual(["100%", "25%", "0.6%"]);
    const prevs = [...chart.querySelectorAll(".prev")].map((rect) => rect.getAttribute("width"));
    expect(prevs).toEqual([`${(8 / 12) * 100}%`, `${(5 / 12) * 100}%`]);
    expect(rows[1]!.querySelector(".fill")!.getAttribute("fill")).toBe("var(--dp-warn)");
  });

  it("draws one line per series through its points", () => {
    const chart = show(LINE);
    const paths = [...chart.querySelectorAll(".frame path")];
    expect(paths).toHaveLength(2);
    expect(paths.every((path) => path.getAttribute("d")!.match(/[ML]/g)!.length === 3)).toBe(true);
    expect([...chart.querySelectorAll("circle title")].map((title) => title.textContent)).toEqual([
      "open, Mon: 4", "open, Tue: 7", "open, Wed: 2", "stale, Mon: 1", "stale, Tue: 0", "stale, Wed: 3",
    ]);
    expect(lineRange(LINE)).toEqual({ min: 0, max: 10 });
    expect(chart.querySelector(".legend")!.textContent).toContain("stale");
  });

  it("stacks each category's series and shows its total", () => {
    const chart = show(STACKED);
    expect(stackTotals(STACKED)).toEqual([7, 6]);
    expect([...chart.querySelectorAll(".total")].map((text) => text.textContent)).toEqual(["7", "6"]);
    // A zero part draws nothing.
    expect(chart.querySelectorAll(".frame rect")).toHaveLength(3);
    expect(chart.querySelector(".legend")!.textContent).toContain("passed 11");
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
    expect(timelineTicks(TIMELINE)).toEqual(["07:00", "08:00", "09:00", "10:00"]);
    expect(timelineAt(TIMELINE, "06:30")).toBe(0);
    expect(timelineAt(TIMELINE, "11:00")).toBe(100);
  });

  it("lays a graph out in layers by depth from its roots, with every edge drawn", () => {
    const chart = show(GRAPH);
    expect(graphLayers(GRAPH)).toEqual([["a"], ["b", "c"], ["d"]]);
    const left = (id: string) => chart.querySelector<HTMLElement>(`[data-node="${id}"]`)!.style.left;
    expect([left("a"), left("b"), left("c"), left("d")]).toEqual(["0px", "224px", "224px", "448px"]);
    expect([...chart.querySelectorAll("[data-edge]")].map((path) => path.getAttribute("data-edge"))).toEqual(["a>b", "a>c", "b>d", "c>d"]);
    expect(chart.querySelector('[data-node="b"]')!.textContent).toContain("step two");
  });

  it("draws a graph with a cycle without hanging, the back edge as-is", () => {
    const cyclic: ChartOf<"graph"> = {
      ...GRAPH, edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "b" }, { from: "c", to: "a" }, { from: "d", to: "d" }],
    };
    // Every node has an incoming edge, so none is a root: all sit in the first layer.
    expect(graphLayers(cyclic)).toEqual([["a", "b", "c", "d"]]);
    const rooted: ChartOf<"graph"> = { ...GRAPH, edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "b" }, { from: "c", to: "d" }] };
    expect(graphLayers(rooted)).toEqual([["a"], ["b"], ["c"], ["d"]]);
    const chart = show(rooted);
    expect(chart.querySelectorAll("[data-edge]")).toHaveLength(4);
    expect(chart.querySelector('[data-edge="c>b"]')!.getAttribute("d")).toMatch(/^M/);
  });

  it("says so when a chart has nothing to draw", () => {
    const chart = show({ type: "chart", kind: "bar", title: "Nothing yet", series: [] });
    expect(chart.textContent).toContain("No data.");
    expect(chart.querySelector("svg.track")).toBeNull();
  });
});

describe("links on marks", () => {
  it("makes each linked mark a link to its target and follows in-report links in place", () => {
    const navigate = vi.fn();
    const bar = show(BAR, { navigate });
    const links = within(bar).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["#r-other", "https://example.com/beta"]);
    expect(links[1]!.getAttribute("target")).toBe("_blank");
    expect(links[1]!.getAttribute("rel")).toBe("noopener noreferrer");
    fireEvent.click(links[0]!);
    expect(navigate).toHaveBeenCalledWith({ to: "other" }, "weekly");
    // An unlinked bar is not a link.
    expect(bar.querySelectorAll(".bar")[2]!.tagName).toBe("SPAN");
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
  it.each([BAR, LINE, STACKED, TIMELINE, GRAPH] as ChartBlock[])("gives the $kind chart a title and a text alternative listing its values", (block) => {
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
    expect(chartText(STACKED)).toEqual(["W1: 7 in all (passed 5, failed 2)", "W2: 6 in all (passed 6, failed 0)"]);
    expect(chartText(TIMELINE)).toEqual([
      "sample-sync: ran at 07:00", "sample-audit: failed at 08:15", "sample-digest: didn't run at 09:30", "sample-index: partial run at 09:45",
    ]);
    expect(chartText(GRAPH)).toEqual([
      "Start, layer 1, leads to Build, Check", "Build (step two), layer 2, leads to Ship", "Check, layer 2, leads to Ship", "Ship, layer 3",
    ]);
  });
});
