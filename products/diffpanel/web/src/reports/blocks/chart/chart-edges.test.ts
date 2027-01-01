import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/svelte";
import { validateReviewRequest, type ReviewReportItem } from "diffpanel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STYLES } from "../../../export/assets";
import { topLevelRules } from "../../../theme/tokens";
import ReportDetail from "../../ReportDetail.svelte";
import { chartText, sum, textWidth, timelineAt, type ChartBlock, type ChartOf } from "./model";
import { canDraw, chartSpec, chartWidth, legendOf, type DrawnChart } from "./spec";
import { coloursFromCss } from "./app-colours";

// Synthetic charts only: the repository is public.

vi.mock("chartfn/echarts", () => ({ fittingHeight: () => undefined, echartsAdapter: {}, chartFn: () => ({ render: () => ({ ok: true, result: { update() {}, dispose() {} } }) }) }));
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
const colours = coloursFromCss(readFileSync(`${import.meta.dirname}/../../../app.css`, "utf8")).light;
const spec = (block: DrawnChart) => chartSpec(block, colours, false);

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

afterEach(cleanup);

describe("series that share a palette colour", () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `s${index + 1}`, values: [index + 1, index + 2] }));
  const marks = (block: DrawnChart) => spec(block).data.series.map((series) => `${String(series.color)} ${String(series.pattern)}`);

  it.each([["line", line(["Mon", "Tue"], many(16))], ["stacked", stacked(["W1", "W2"], many(16))]] as const)("are told apart in a %s chart, up to 16 of them", (_name, block) => {
    expect(new Set(marks(block)).size).toBe(16);
    expect(spec(block).data.series.map((series) => series.pattern)).toEqual(legendOf(block).map((entry) => entry.pattern));
  });

  it("stay plain while no palette colour repeats", () => {
    // A tone takes no place in the palette.
    const series = many(5).map((entry, index) => (index === 0 ? { ...entry, tone: "danger" as const } : entry));
    expect(legendOf(line(["Mon", "Tue"], series)).map((entry) => entry.pattern)).toEqual(Array(5).fill("solid"));
  });

  it("get a free colour when the tone of another one has theirs, and a pattern when none is free", () => {
    const toned = (count: number) => many(count).map((entry, index) => (index === 1 ? { ...entry, tone: "info" as const } : entry));
    const colours = (count: number) => legendOf(line(["Mon", "Tue"], toned(count))).map((entry) => [entry.colour, entry.pattern]);
    expect(colours(3)).toEqual([["var(--dp-ok)", "solid"], ["var(--dp-accent)", "solid"], ["var(--dp-warn)", "solid"]]);
    expect(colours(5).map(([, pattern]) => pattern)).toEqual(["solid", "solid", "solid", "solid", "dashed"]);
    expect(new Set(marks(line(["Mon", "Tue"], toned(12)))).size).toBe(12);
  });
});

describe("extreme values", () => {
  const BIG = 1e308;

  it.each([
    ["line", line(["Mon", "Tue"], [{ label: "a", values: [BIG, -BIG] }])],
    ["line up to the largest number", line(["Mon", "Tue"], [{ label: "a", values: [Number.MAX_VALUE, -Number.MAX_VALUE] }])],
    ["stacked past the largest number", stacked(["W1", "W2"], [{ label: "a", values: [BIG, -BIG] }, { label: "b", values: [BIG, -BIG] }])],
    ["bar", { type: "chart", kind: "bar", title: "Bar", series: [{ label: "a", value: BIG }, { label: "b", value: 1, prev: -BIG }] }],
    ["pie", { type: "chart", kind: "pie", title: "Pie", series: [{ label: "a", value: BIG }, { label: "b", value: BIG }] }],
    ["scatter", { type: "chart", kind: "scatter", title: "Scatter", series: [{ label: "a", points: [{ x: BIG, y: 1 }, { x: -BIG, y: 2 }] }] }],
  ] as [string, DrawnChart][])("show a %s chart's values as a list", (_name, block) => {
    expect(canDraw(block)).toBe(false);
    const chart = show(block);
    expect(all(chart, ".frame > .values li").map((row) => row.textContent)).toEqual(chartText(block));
    expect(chart.querySelector(".reason")!.textContent).toBe("This chart could not be drawn. These are its values.");
    expect(chart.querySelector(".canvas, .legend")).toBeNull();
    expect(chart.outerHTML).not.toMatch(/NaN|Infinity|∞/);
  });

  it("are drawn while the scale can hold them, its fixed end included", () => {
    const low = line(["Mon"], [{ label: "a", values: [-1e306] }]);
    expect([canDraw({ ...low, max: 1e306 }), canDraw({ ...low, max: 1.7e308 })]).toEqual([true, false]);
    expect(canDraw({ ...stacked(["W1"], [{ label: "a", values: [1] }]), max: 1.7e308 })).toBe(false);
    expect(canDraw({ type: "chart", kind: "bar", title: "Bar", max: 1.7e308, series: [{ label: "a", value: 1 }] })).toBe(false);
    expect(canDraw(line(["Mon", "Tue"], [{ label: "a", values: [1e300, -1e300] }]))).toBe(true);
  });
});

describe("a stacked chart", () => {
  it("shows a balanced column of decimals as 0", () => {
    const block = stacked(["W1"], [{ label: "a", values: [0.1] }, { label: "b", values: [0.2] }, { label: "c", values: [-0.3] }]);
    expect(spec(block).data.totals).toEqual(["0"]);
    expect(chartText(block)).toEqual(["W1: 0 in all (a 0.1, b 0.2, c -0.3)", "Sum of a: 0.1", "Sum of b: 0.2", "Sum of c: -0.3"]);
  });

  it("keeps a small total beside large parts, and balances the legend's totals too", () => {
    const total = (...values: number[]) => sum(values);
    expect([total(1e9, 0.5, -1e9), total(1e-200, 2e-200), total(1.25, -0.75)]).toEqual([0.5, 3e-200, 0.5]);
    expect(legendOf(stacked(["W1", "W2", "W3"], [{ label: "net", values: [0.1, 0.2, -0.3] }]))[0]!.sum).toBe("0");
  });

  it("shows 0 when a computed offset cancels its own subtotal", () => {
    const block = stacked(["W1"], [{ label: "a", values: [0.1] }, { label: "b", values: [0.2] }, { label: "c", values: [-(0.1 + 0.2)] }]);
    expect(spec(block).data.totals).toEqual(["0"]);
    expect(chartText(block)).toEqual(["W1: 0 in all (a 0.1, b 0.2, c -0.3)", "Sum of a: 0.1", "Sum of b: 0.2", "Sum of c: -0.3"]);
    expect(legendOf(stacked(["W1", "W2", "W3"], [{ label: "net", values: [-(0.1 + 0.2), 0.1, 0.2] }]))[0]!.sum).toBe("0");
    const many = Array.from({ length: 100 }, (_, index) => index / 10 + 0.01);
    expect(sum([...many, -many.reduce((so, value) => so + value, 0)])).toBe(0);
    const offset = (...values: number[]) => sum([...values, -values.reduce((so, value) => so + value, 0)]);
    expect([offset(1000.1, -1000), offset(0.1, 0.2, -0.3), offset(286_296.1, 0.1, 1e8, -1e8), sum([1 / 3, 1 / 3, 1 / 3, -1])]).toEqual([0, 0, 0, 0]);
  });

  it("shows a total below one trillionth of its largest part as 0, and every other total as it is", () => {
    expect([sum([1, 0.99e-12, -1]), sum([1, 1.01e-12, -1])]).toEqual([0, 1.01e-12]);
    // The limit is relative and by absolute value, so it holds for large, small and negative numbers too.
    expect([sum([-1e15, 1e15, -999]), sum([-1e15, 1e15, -1001])]).toEqual([0, -1001]);
    expect([sum([-4e-6, 3e-18, 4e-6]), sum([-4e-6, 5e-18, 4e-6])]).toEqual([0, 5e-18]);
    expect([sum([0.1, 0.2, -0.3]), sum([0.000001, 0.000002]), sum([1e-20 / 3]), sum([0, 0])]).toEqual([0, 0.000003, 1e-20 / 3, 0]);
    expect(sum([0.1, 0.2, -(0.1 + 0.2), 1e-12])).toBeCloseTo(1e-12, 15);
  });

  it("shows 0 for a tiny remainder in the drawing and the text, in whatever order the parts are listed", () => {
    const values = [1 / 3, 2 ** -54, 0.5, -(1 / 3), -0.5];
    const block = stacked(["W1"], values.map((value, index) => ({ label: `s${index}`, values: [value] })));
    expect(spec(block).data.totals).toEqual(["0"]);
    expect(chartText(block)[0]).toMatch(/^W1: 0 in all /);
    const offset = -(1000.1 + 0.2 - 1000.1);
    expect([sum([1000.1, -1000.1, 0.2, offset]), sum([offset, 0.2, 1000.1, -1000.1])]).toEqual([0, 0]);
    const balanced = (...parts: number[]) => sum([...parts, -parts.reduce((so, value) => so + value, 0)]);
    expect([balanced(1 / 3, 0.5, -(1 / 3), -0.5, 0.2), balanced(1000.1, 0.2, -1000.1), sum([1 / 3, -(1 / 3), 0.1, 0.2, -(0.1 + 0.2)])]).toEqual([0, 0, 0]);
  });

  it("shows the real total of a column of small numbers", () => {
    const block = stacked(["W1"], [{ label: "a", values: [0.000001] }, { label: "b", values: [0.000002] }]);
    expect(spec(block).data.totals).toEqual(["0.000003"]);
  });

  it("is wide enough for each column's category and total", () => {
    const one = [{ label: "a", values: [1, 1] }];
    const width = (categories: string[], values = one) => chartWidth(stacked(categories, values));
    // 56 for a column with short texts.
    expect(width(["W1", "W2"]) - 2 * 56).toBeLessThan(80);
    expect(width(["W1", "W2"])).toBeGreaterThanOrEqual(2 * 56);
    expect(width(["Customer notifications", "W2"])).toBeGreaterThan(2 * 22 * 7);
    expect(width(["W1", "W2"], [{ label: "a", values: [1, 1_234_567_890_123] }])).toBeGreaterThan(2 * "1,234,567,890,123".length * 7);
    // A longer label or total has no more than 200.
    const long = "Payments and checkout processes of all shops in every country";
    expect(width([long, "W2"])).toBe(width([long.repeat(3), "W2"]));
    expect(width([long, "W2"]) - 2 * 200).toBeLessThan(80);
    expect(chartWidth({ ...stacked(["W1", "W2"], one), unit: long }) - 2 * 200).toBeLessThan(120);
    // As far as a picture can be drawn.
    expect(chartWidth(stacked(Array.from({ length: 200 }, (_, index) => `W${index}`), [{ label: "a", values: Array<number>(200).fill(1) }]))).toBe(4096);
  });

  it("never takes text for narrower than ChartFn does", () => {
    // Parts of the font size, by kind of character, as ChartFn estimates them.
    for (const [characters, part] of [[".il", 0.36], ["( t", 0.45], ["m%", 0.98], ["W@", 1.05], ["AÄ&", 0.8], ["a0ü€", 0.66], ["漢🙂", 1.3]] as const) {
      for (const character of characters.match(/./gu)!) expect(textWidth(character, 12), character).toBeGreaterThanOrEqual(part * 12);
    }
    expect(chartWidth(stacked(Array(8).fill("Payments and checkout") as string[], [{ label: "a", values: Array<number>(8).fill(1) }]))).toBeGreaterThan(8 * (textWidth("Payments and checkout", 12) + 4) + 40);
  });

  it("has room for the total of the visible series when that is the longer one", () => {
    const block = stacked(["W1"], [{ label: "in", values: [1_000_000_000] }, { label: "out", values: [-999_999_999] }]);
    expect(chartWidth(block, [0])).toBeGreaterThan(chartWidth(block));
    expect(chartWidth(block, [0, 1])).toBe(chartWidth(block));
  });

  it("scrolls in its frame when it is wider", () => {
    const block = stacked(["W1", "W2"], [{ label: "a", values: [1, 2] }]);
    expect(show(block).querySelector<HTMLElement>(".drawing")!.style.minWidth).toBe(`${chartWidth(block)}px`);
    expect(style("ChartBlock.svelte", ".frame")).toContain("overflow-x: auto");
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
