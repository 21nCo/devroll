import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/svelte";
import { validateReviewRequest, type ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it } from "vitest";
import { STYLES } from "../../../export/assets";
import { topLevelRules } from "../../../theme/tokens";
import ReportDetail from "../../ReportDetail.svelte";
import { barScale, chartText, stackColumns, sum, timelineAt, type ChartBlock, type ChartOf } from "./model";

// Synthetic charts only: the repository is public.

function show(chart: ChartBlock): HTMLElement {
  const item: ReviewReportItem = { id: "sample", type: "report", title: "Sample report", summary: "A synthetic report.", report: { source: "sample-routine", blocks: [chart] } };
  const validation = validateReviewRequest({
    schema: "diffpanel.review/1", reviewId: "sample", revision: 1, title: "Sample", ask: "Read.", requestedBy: { agent: "sample-agent" },
    createdAt: "2026-12-16T09:30:00.000Z", groups: [], items: [item],
  });
  expect(validation.valid, JSON.stringify(validation)).toBe(true);
  return render(ReportDetail, { item, items: [item], mode: "app" }).container.querySelector<HTMLElement>('[data-block="chart"]')!;
}

const all = <T extends Element = Element>(root: ParentNode, selector: string) => [...root.querySelectorAll<T>(selector)];
const num = (element: Element, name: string) => Number(element.getAttribute(name));
/** The width these tests expect of a label: 6 units per character at size 10. */
const wide = (text: string, size = 10) => (text.length * 6 * size) / 10;

/** The declarations of a component's one rule for `selector`. */
function style(component: string, selector: string): string {
  const source = readFileSync(`${import.meta.dirname}/${component}`, "utf8");
  const own = topLevelRules(source.match(/<style>([\s\S]*)<\/style>/)![1]!).filter((rule) => rule.selector === selector);
  expect(own).toHaveLength(1);
  return own[0]!.body;
}

const line = (x: string[], series: ChartOf<"line">["series"]): ChartOf<"line"> => ({ type: "chart", kind: "line", title: "Line", x, series });
const stacked = (categories: string[], series: ChartOf<"stacked">["series"]): ChartOf<"stacked"> => ({ type: "chart", kind: "stacked", title: "Stacked", categories, series });
const graph = (ids: string[], edges: [string, string][]): ChartOf<"graph"> => ({
  type: "chart", kind: "graph", title: "Graph", nodes: ids.map((id) => ({ id, label: `Node ${id}` })), edges: edges.map(([from, to]) => ({ from, to })),
});

/** The x labels as drawn, each with the stretch its estimated width covers. */
function xLabels(chart: HTMLElement) {
  return all(chart, ".frame text.axis").filter((text) => num(text, "y") > 150).map((text) => {
    const [x, width, anchor] = [num(text, "x"), wide(text.textContent!), text.getAttribute("text-anchor")];
    const start = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
    return { text: text.textContent!, start, end: start + width };
  });
}

afterEach(cleanup);

describe("a line chart with many points", () => {
  const days = Array.from({ length: 31 }, (_, index) => `Dec ${index + 1}`);

  it.each([["short", 1], ["long", 1_000_000]])("shows only the x labels that fit beside %s y numbers, with the first and the last", (_name, factor) => {
    const chart = show(line(days, [{ label: "open", values: days.map((_, index) => (index + 1) * factor) }]));
    const labels = xLabels(chart);
    expect(labels.length).toBeGreaterThan(5);
    expect([labels[0]!.text, labels.at(-1)!.text]).toEqual(["Dec 1", "Dec 31"]);
    labels.slice(1).forEach((label, index) => expect(label.start).toBeGreaterThanOrEqual(labels[index]!.end));
    // Every point still names its day in full.
    expect(all(chart, "circle title").map((title) => title.textContent!.split(":")[0])).toEqual(days.map((day) => `open, ${day}`));
  });

  it("widens the drawing when the first and the last label alone do not fit", () => {
    const long = ["a".repeat(60), "middle", "b".repeat(60)];
    const labels = xLabels(show(line(long, [{ label: "open", values: [1, 2, 3] }])));
    expect(labels.map((label) => label.text)).toEqual([long[0], long[2]]);
    expect(labels[1]!.start).toBeGreaterThanOrEqual(labels[0]!.end);
  });

  it("keeps its axis text at 9px or more in a frame that scrolls", () => {
    const chart = show(line(["Mon", "Tue"], [{ label: "open", values: [1, 2] }]));
    const svg = chart.querySelector<SVGElement>(".frame > svg")!;
    const width = Number(svg.getAttribute("viewBox")!.split(" ")[2]);
    expect(svg.style.minWidth).toBe("504px");
    expect((10 * Number.parseFloat(svg.style.minWidth)) / width).toBeGreaterThanOrEqual(9);
    expect(style("LineChart.svelte", ".axis")).toContain("font-size: 10px");
    expect(style("ChartBlock.svelte", ".frame")).toContain("overflow-x: auto");
  });
});

describe("series that share a palette colour", () => {
  const six = Array.from({ length: 6 }, (_, index) => ({ label: `s${index + 1}`, values: [index + 1, index + 2] }));

  it("have different lines, the same in the legend", () => {
    const chart = show(line(["Mon", "Tue"], six));
    const mark = (element: Element) => `${element.getAttribute("stroke")} ${element.getAttribute("stroke-dasharray")}`;
    const drawn = all(chart, ".frame > svg path").map(mark);
    expect(new Set(drawn).size).toBe(6);
    expect(all(chart, ".legend line").map(mark)).toEqual(drawn);
  });

  it("have different fills, the same in the legend", () => {
    const chart = show(stacked(["W1"], six.map(({ label, values }) => ({ label, values: values.slice(1) }))));
    const drawn = all(chart, ".frame > svg > rect").map((rect) => rect.getAttribute("fill")!);
    expect(new Set(drawn).size).toBe(6);
    expect(all(chart, ".legend span").map((entry) => entry.querySelector("rect")?.getAttribute("fill") ?? entry.querySelector("i")!.getAttribute("style")!.match(/var\([^)]*\)/)![0])).toEqual(drawn);
    // Each patterned fill exists, in its series' own colour.
    const patterns = drawn.slice(4).map((fill) => chart.querySelector(`[id="${fill.match(/^url\(#(.+)\)$/)![1]}"]`)!);
    expect(patterns.map((pattern) => pattern.querySelector("rect")!.getAttribute("fill"))).toEqual(drawn.slice(0, 2));
  });

  it.each([6, 9])("show the legend's marks for %i series with a single point", (count) => {
    const chart = show(line(["Mon"], Array.from({ length: count }, (_, index) => ({ label: `s${index + 1}`, values: [index + 1] }))));
    const mark = (element: Element, length: number) => `${element.getAttribute("stroke")} ${element.getAttribute("stroke-dasharray")} ${length}`;
    // A path that only moves to its point draws nothing, so the drawn length counts too.
    const drawn = all(chart, ".frame > svg path").map((path) => mark(path, Number(path.getAttribute("d")!.match(/ h([\d.]+)$/)?.[1] ?? 0)));
    expect(new Set(drawn).size).toBe(count);
    expect(all(chart, ".legend line").map((sample) => mark(sample, num(sample, "x2")))).toEqual(drawn);
    // The point of a dashed line does not cover its dashes.
    expect(all(chart, "circle").map((point) => point.getAttribute("fill") === "transparent" && !point.hasAttribute("stroke"))).toEqual(drawn.map((_, index) => index >= 4));
  });

  it("keep a single point plain while no palette colour repeats", () => {
    const chart = show(line(["Mon"], six.slice(0, 4).map(({ label, values }) => ({ label, values: values.slice(1) }))));
    expect(all(chart, ".frame > svg path").map((path) => path.getAttribute("d"))).toEqual(all(chart, "circle").map((point) => `M${num(point, "cx").toFixed(1)},${num(point, "cy").toFixed(1)}`));
    expect(all(chart, ".legend i")).toHaveLength(4);
  });

  it("show their colour in however thin a segment", () => {
    const chart = show(stacked(["W1"], Array.from({ length: 40 }, (_, index) => ({ label: `s${index}`, values: [1] }))));
    const patterns = all(chart, "pattern");
    expect(patterns).toHaveLength(36);
    for (const pattern of patterns) {
      const [size, stripe] = [num(pattern, "width"), num(pattern.querySelector(".stripe")!, "width")];
      const angle = (Number(pattern.getAttribute("patternTransform")!.match(/^rotate\((\d+)\)$/)![1]) * Math.PI) / 180;
      const striped = (x: number, y: number) => {
        const across = x * Math.cos(angle) + y * Math.sin(angle);
        return across - size * Math.floor(across / size) < stripe;
      };
      // At every height, the 28 units a segment is wide show at least some of its own colour.
      for (let y = 0; y < size * 2; y += 0.25) {
        expect(Array.from({ length: 57 }, (_, step) => striped(step / 2, y)), `${pattern.id} at ${y}`).toContain(false);
      }
    }
  });

  it("stay plain while no palette colour repeats", () => {
    const series = six.map((entry, index) => (index === 0 ? { ...entry, tone: "danger" as const } : entry)).slice(0, 5);
    const lines = show(line(["Mon", "Tue"], series));
    expect(all(lines, "[stroke-dasharray]")).toEqual([]);
    expect(all(lines, ".legend i")).toHaveLength(5);
    cleanup();
    expect(all(show(stacked(["W1", "W2"], series)), "pattern")).toEqual([]);
  });

  it("have different marks however many they are", () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ label: `s${index}`, values: [index, 1] }));
    const lines = all(show(line(["Mon", "Tue"], many)), ".frame > svg path");
    expect(new Set(lines.map((path) => `${path.getAttribute("stroke")} ${path.getAttribute("stroke-dasharray")}`)).size).toBe(40);
    cleanup();
    const patterns = all(show(stacked(["W1", "W2"], many)), "pattern");
    expect(new Set(patterns.map((pattern) => `${pattern.querySelector("rect")!.getAttribute("fill")} ${pattern.getAttribute("width")} ${pattern.getAttribute("patternTransform")}`)).size).toBe(36);
  });
});

describe("extreme values", () => {
  const BIG = 1e308;
  const written = (chart: HTMLElement) => chart.outerHTML;

  it.each([
    ["line", line(["Mon", "Tue"], [{ label: "a", values: [BIG, -BIG] }])],
    ["line up to the largest number", line(["Mon", "Tue"], [{ label: "a", values: [Number.MAX_VALUE, -Number.MAX_VALUE] }])],
    ["stacked", stacked(["W1", "W2"], [{ label: "a", values: [BIG, -BIG] }, { label: "b", values: [-BIG, BIG] }])],
    ["stacked past the largest number", stacked(["W1", "W2"], [{ label: "a", values: [BIG, -BIG] }, { label: "b", values: [BIG, -BIG] }])],
    ["bar", { type: "chart", kind: "bar", title: "Bar", series: [{ label: "a", value: BIG }, { label: "b", value: -BIG }] }],
  ] as [string, ChartBlock][])("keep a %s chart's geometry finite", (_name, block) => {
    expect(written(show(block))).not.toMatch(/NaN|Infinity|∞/);
  });

  it("keep their places in the drawing", () => {
    const [top, bottom] = all(show(line(["Mon", "Tue"], [{ label: "a", values: [BIG, -BIG] }])), "circle").map((point) => num(point, "cy"));
    expect([top, bottom]).toEqual([12, 136]);
    expect(barScale({ type: "chart", kind: "bar", title: "Bar", series: [{ label: "a", value: BIG }, { label: "b", value: -BIG }] }).zero).toBe(50);
    const { columns, min, max } = stackColumns(stacked(["W1", "W2"], [{ label: "a", values: [BIG, 0] }, { label: "b", values: [BIG, BIG] }]));
    expect(min).toBe(0);
    expect(columns.map((column) => column.up / max)).toEqual([1, 0.5]);
    expect(columns[0]!.total).toBe(2n * BigInt(BIG.toLocaleString("en-GB", { useGrouping: false })));
  });
});

describe("a stacked chart", () => {
  it("shows a balanced column of decimals as 0", () => {
    const block = stacked(["W1"], [{ label: "a", values: [0.1] }, { label: "b", values: [0.2] }, { label: "c", values: [-0.3] }]);
    expect(show(block).querySelector(".total")!.textContent).toBe("0");
    expect(chartText(block)).toEqual(["W1: 0 in all (a 0.1, b 0.2, c -0.3)"]);
  });

  it("keeps a small total beside large parts, and balances the legend's totals too", () => {
    const total = (...values: number[]) => stackColumns(stacked(["W1"], values.map((value, index) => ({ label: `s${index}`, values: [value] })))).columns[0]!.total;
    expect([total(1e15, 0.5, -1e15), total(1e-200, 2e-200), total(1.25, -0.75)]).toEqual([0.5, 3e-200, 0.5]);
    const chart = show(stacked(["W1", "W2", "W3"], [{ label: "net", values: [0.1, 0.2, -0.3] }]));
    expect(chart.querySelector(".legend")!.textContent!.trim()).toBe("net 0");
  });

  it("shows 0 when a computed offset cancels its own subtotal", () => {
    const block = stacked(["W1"], [{ label: "a", values: [0.1] }, { label: "b", values: [0.2] }, { label: "c", values: [-(0.1 + 0.2)] }]);
    expect(show(block).querySelector(".total")!.textContent).toBe("0");
    expect(chartText(block)).toEqual(["W1: 0 in all (a 0.1, b 0.2, c -0.3)"]);
    cleanup();
    const chart = show(stacked(["W1", "W2", "W3"], [{ label: "net", values: [-(0.1 + 0.2), 0.1, 0.2] }]));
    expect(chart.querySelector(".legend")!.textContent!.trim()).toBe("net 0");
    const many = Array.from({ length: 100 }, (_, index) => index / 10 + 0.01);
    expect(sum([...many, -many.reduce((so, value) => so + value, 0)])).toBe(0);
    const offset = (...values: number[]) => sum([...values, -values.reduce((so, value) => so + value, 0)]);
    expect([offset(1000.1, -1000), offset(0.1, 0.2, -0.3), offset(286_296.1, 0.1, 1e8, -1e8), sum([1 / 3, 1 / 3, 1 / 3, -1])]).toEqual([0, 0, 0, 0]);
  });

  it("keeps a small total that is no rounding error", () => {
    expect(sum([1e15, 0.25, -1e15])).toBe(0.25);
    expect(sum([Number.MAX_SAFE_INTEGER, 1 - Number.MAX_SAFE_INTEGER])).toBe(1);
    expect(sum([1e15, -1e15, 0.1 + 0.2])).toBe(0.1 + 0.2);
    expect(sum([1e17, 1, -1e17])).toBe(1);
    expect(sum([0.1, 0.2, -(0.1 + 0.2), 1e-12])).toBeCloseTo(1e-12, 15);
    expect(sum([1e-20 / 3])).toBe(1e-20 / 3);
  });

  it("keeps a small value beside equal and opposite ones", () => {
    const tiny = 2 ** -54;
    expect(sum([1 / 3, -(1 / 3), tiny])).toBe(tiny);
    expect([sum([tiny, 1 / 3, -(1 / 3)]), sum([1 / 3, tiny, -(1 / 3)]), sum([1 / 3, 1 / 7, tiny, -(1 / 7), -(1 / 3)])]).toEqual([tiny, tiny, tiny]);
    expect(sum([1e15, -1e15, 1 / 3, -0.3333])).toBeCloseTo(1 / 30000, 12);
    const block = stacked(["W1"], [{ label: "a", values: [1 / 3] }, { label: "b", values: [-(1 / 3)] }, { label: "c", values: [tiny] }]);
    expect(show(block).querySelector(".total")!.textContent).toBe("0.0000000000000000555");
    expect(chartText(block)[0]).toMatch(/^W1: 0\.0000000000000000555 in all /);
    // A computed offset still cancels its subtotal beside such a pair.
    expect([sum([1 / 3, -(1 / 3), 0.1, 0.2, -(0.1 + 0.2)]), sum([0.1, 0.2, -0.3])]).toEqual([0, 0]);
  });

  it("keeps a small value beside several pairs that cancel, whatever their own rounding error", () => {
    const tiny = 2 ** -54;
    const values = [1 / 3, tiny, 0.5, -(1 / 3), -0.5];
    expect([sum(values), sum(values.map((value) => -value))]).toEqual([tiny, -tiny]);
    // Also beside parts that balance without an error, and beside a far smaller one.
    expect([sum([...values, 1, 2, -3]), sum([...values, 2 ** -110])]).toEqual([tiny, tiny]);
    const block = stacked(["W1"], values.map((value, index) => ({ label: `s${index}`, values: [value] })));
    expect(show(block).querySelector(".total")!.textContent).toBe("0.0000000000000000555");
    expect(chartText(block)[0]).toMatch(/^W1: 0\.0000000000000000555 in all /);
    // An offset computed from such pairs and other parts still gives 0.
    const offset = (...parts: number[]) => sum([...parts, -parts.reduce((so, value) => so + value, 0)]);
    expect([offset(1 / 3, 0.5, -(1 / 3), -0.5, 0.2), offset(1000.1, 0.2, -1000.1)]).toEqual([0, 0]);
  });

  it("gives each column at least the width of its category and its total", () => {
    const categories = ["Payments and invoices", "Search", "Customer notifications", "Docs", "Background workers", "Sign-in"];
    const chart = show(stacked(categories, [{ label: "a", values: [1, 1_234_567_890_123, 3, 4, 5, 6] }]));
    const texts = (selector: string, size: number) => all(chart, `.frame > svg ${selector}`).map((text) => ({ x: num(text, "x"), half: wide(text.textContent!, size) / 2 }));
    for (const row of [texts(".axis", 10), texts(".total", 11)]) {
      expect(row).toHaveLength(6);
      expect(row[0]!.x - row[0]!.half).toBeGreaterThanOrEqual(0);
      row.slice(1).forEach((label, index) => expect(label.x - label.half).toBeGreaterThanOrEqual(row[index]!.x + row[index]!.half));
      expect(row.at(-1)!.x + row.at(-1)!.half).toBeLessThanOrEqual(num(chart.querySelector(".frame > svg")!, "width"));
    }
  });

  it("keeps the 56-unit columns when their labels fit", () => {
    const chart = show(stacked(["W1", "W2", "W3", "W4", "W5", "W6"], [{ label: "a", values: [1, 2, 3, 4, 5, 6] }]));
    expect(all(chart, ".frame > svg .axis").map((text) => num(text, "x"))).toEqual([28, 84, 140, 196, 252, 308]);
  });
});

type Point = [number, number];
/** Points along a drawn path, close together. */
function along(path: string): Point[] {
  const points: Point[] = [];
  let at: Point = [0, 0];
  for (const [, command, rest] of path.matchAll(/([MLQC])([^MLQC]*)/g)) {
    const numbers = rest!.trim().split(/[\s,]+/).map(Number);
    const stops: Point[] = [at];
    for (let index = 0; index < numbers.length; index += 2) stops.push([numbers[index]!, numbers[index + 1]!]);
    const end = stops.at(-1)!;
    if (command !== "M") {
      for (let step = 0; step <= 400; step += 1) {
        // De Casteljau's construction covers lines and both kinds of curve.
        let level = stops;
        while (level.length > 1) level = level.slice(1).map(([x, y], index): Point => [level[index]![0] + ((x - level[index]![0]) * step) / 400, level[index]![1] + ((y - level[index]![1]) * step) / 400]);
        points.push(level[0]!);
      }
    }
    at = end;
  }
  return points;
}

/** The nodes whose box the drawn edge runs behind. */
function behind(chart: HTMLElement, edge: string): string[] {
  const points = along(chart.querySelector(`[data-edge="${edge}"]`)!.getAttribute("d")!);
  return all<HTMLElement>(chart, "[data-node]").filter((node) => {
    const [left, top, width, height] = [node.style.left, node.style.top, node.style.width, node.style.height].map(Number.parseFloat) as [number, number, number, number];
    return points.some(([x, y]) => x > left + 0.5 && x < left + width - 0.5 && y > top + 0.5 && y < top + height - 0.5);
  }).map((node) => node.dataset.node!);
}

describe("a graph's edges back to an earlier column", () => {
  it.each<[string, ChartOf<"graph">, string]>([
    ["the next column, with several nodes", graph(["a", "b", "c", "d", "e"], [["a", "b"], ["a", "c"], ["a", "d"], ["b", "e"], ["e", "b"]]), "e>b"],
    ["a column further back", graph(["a", "b", "c", "d", "e", "f"], [["a", "b"], ["a", "c"], ["a", "d"], ["b", "e"], ["e", "f"], ["f", "b"]]), "f>b"],
    ["the first column, from above other nodes", graph(["a", "b", "c", "d"], [["a", "b"], ["a", "c"], ["a", "d"], ["b", "a"]]), "b>a"],
  ])("cross no node on the way to %s", (_name, block, edge) => {
    const chart = show(block);
    expect(behind(chart, edge)).toEqual([]);
    // The edge ends at its target's side.
    const target = chart.querySelector<HTMLElement>(`[data-node="${edge.split(">")[1]}"]`)!;
    expect(along(chart.querySelector(`[data-edge="${edge}"]`)!.getAttribute("d")!).at(-1)![0]).toBe(Number.parseFloat(target.style.left) + 178);
  });

  it("keep their own lines and stay inside the drawing", () => {
    const chart = show(graph(["a", "b", "c", "d", "e", "f", "g"], [["a", "b"], ["a", "c"], ["a", "d"], ["b", "e"], ["c", "f"], ["e", "g"], ["f", "g"], ["g", "b"], ["g", "c"], ["a", "g"]]));
    const height = Number.parseFloat(chart.querySelector<HTMLElement>(".graph")!.style.height);
    const lows = ["g>b", "g>c"].map((edge) => Math.max(...along(chart.querySelector(`[data-edge="${edge}"]`)!.getAttribute("d")!).map(([, y]) => y)));
    expect(new Set(lows).size).toBe(2);
    expect(Math.max(...lows)).toBeLessThan(height);
    expect([...behind(chart, "g>b"), ...behind(chart, "g>c")]).toEqual([]);
  });
});

describe("a graph with many edges that skip a column", () => {
  // The x of each edge's two long vertical stretches: out of its source, and into its target.
  const tracks = (chart: HTMLElement, edges: [string, string][]) => edges.map(([from, to]) => {
    const corners = [...chart.querySelector(`[data-edge="${from}>${to}"]`)!.getAttribute("d")!.matchAll(/Q([\d.]+),/g)].map((match) => Number(match[1]));
    return { exit: corners[0]!, entry: corners.at(-1)! };
  });
  const left = (chart: HTMLElement, id: string) => Number.parseFloat(chart.querySelector<HTMLElement>(`[data-node="${id}"]`)!.style.left);

  it.each([6, 24])("gives %i of them their own tracks in a shared gap", (count) => {
    // Half of the edges leave column 3 and half enter column 4, so all of them run through the gap between.
    const half = count / 2;
    const ids = Array.from({ length: half }, (_, index) => index);
    const into = ids.map((id): [string, string] => ["a", `in${id}`]);
    const out = ids.map((id): [string, string] => ["c", `out${id}`]);
    const block = graph(
      ["a", "b", "c", "d", "e", ...ids.map((id) => `in${id}`), ...ids.map((id) => `out${id}`)],
      [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"], ...ids.flatMap((id): [string, string][] => [["c", `in${id}`], ["d", `out${id}`]]), ...out, ...into],
    );
    const chart = show(block);
    const exits = tracks(chart, out).map(({ exit }) => exit);
    const entries = tracks(chart, into).map(({ entry }) => entry);
    expect(new Set([...exits, ...entries]).size).toBe(count);
    for (const x of [...exits, ...entries]) {
      expect(x).toBeGreaterThan(left(chart, "c") + 178);
      expect(x).toBeLessThan(left(chart, "d"));
    }
    expect(Math.max(...exits)).toBeLessThan(Math.min(...entries));
    for (const [from, to] of [...into, ...out]) expect(behind(chart, `${from}>${to}`)).toEqual([]);
  });
});

describe("a run just outside an overnight window", () => {
  const night: ChartOf<"timeline"> = {
    type: "chart", kind: "timeline", title: "Night runs", from: "22:00", to: "02:00",
    rows: [{ label: "early", time: "21:55", status: "success" }, { label: "late", time: "02:10", status: "failed" }, { label: "inside", time: "01:00", status: "success" }],
  };

  it("sits at the end nearer by the clock", () => {
    expect(night.rows.map((row) => timelineAt(night, row.time))).toEqual([0, 100, 75]);
    expect(timelineAt({ ...night, to: "00:00" }, "21:55")).toBe(0);
    const chart = show(night);
    expect(all<HTMLElement>(chart, ".run .at").map((at) => at.style.left)).toEqual(["0%", "100%", "75%"]);
  });

  it("has a hollow pin", () => {
    expect(all(show(night), ".run").map((run) => run.classList.contains("outside"))).toEqual([true, true, false]);
    const hollow = style("TimelineChart.svelte", ".runs > :global(.outside .pin)");
    expect(hollow).toContain("background: var(--dp-card)");
    expect(hollow).toMatch(/box-shadow: inset 0 0 0 [\d.]+px var\(--fill\)/);
  });

  it("names the window and the next day in the text alternative", () => {
    expect(chartText(night)).toEqual([
      "Window: 22:00 to 02:00 the next day", "early: ran at 21:55, outside the window", "late: failed at 02:10, outside the window", "inside: ran at 01:00",
    ]);
    expect(show(night).querySelector(".frame")!.getAttribute("aria-label")).toBe("Night runs (chart, 22:00 to 02:00 the next day)");
    cleanup();
    expect(show({ ...night, from: "06:00", to: "10:00" }).querySelector(".frame")!.getAttribute("aria-label")).toBe("Night runs (chart, 06:00 to 10:00)");
  });
});

describe("bold text in the export", () => {
  it("has a face of weight 700, which strong text uses", () => {
    const faces = [...STYLES.matchAll(/@font-face\{[^}]*font-weight:(\d+);[^}]*src:url\(([^)]+)\)/g)].map(([, weight, source]) => ({ weight: Number(weight), source: source! }));
    expect(faces.map((face) => face.weight)).toEqual([400, 500, 700]);
    expect(new Set(faces.map((face) => face.source)).size).toBe(3);
    expect(faces[2]!.source).toMatch(/TwentyOneNativeBold|^data:font\/woff2/);
    // A browser gives text heavier than 500 the lightest face of at least its weight.
    const strong = Number(style("../card/ReportCard.svelte", "strong").match(/font-weight: (\d+)/)![1]);
    expect(strong).toBeGreaterThan(500);
    expect(faces.find((face) => face.weight >= strong)!.weight).toBe(700);
  });
});
