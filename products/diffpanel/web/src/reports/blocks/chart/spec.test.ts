import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withUnit, type ChartOf } from "./model";
import { chartSpec, defaultChartHeight, legendOf, linkAt, showsData, toBlock, toDrawing, zooms, type DrawnChart } from "./spec";
import { coloursFromCss } from "./app-colours";

// Synthetic charts only: the repository is public.

const { light: colours } = coloursFromCss(readFileSync(`${import.meta.dirname}/../../../app.css`, "utf8"));
const { theme, tones } = colours;
const [accent, ok, warn, later] = theme.palette;
const always = { legend: { show: false }, tooltip: true, theme };
const page = (block: DrawnChart, shown?: number[]) => chartSpec(block, colours, true, shown);

const BAR: ChartOf<"bar"> = {
  type: "chart", kind: "bar", title: "Merged by area", unit: "PRs", max: 20,
  series: [{ label: "Command line", value: 12, prev: 10, link: { to: "cli-report" } }, { label: "Docs", value: 3, tone: "neutral" }],
};
const LINE: ChartOf<"line"> = {
  type: "chart", kind: "line", title: "Open issues", x: ["Mon", "Tue", "Wed"],
  series: [{ label: "Bugs", values: [8, 6, 5], tone: "danger" }, { label: "Ideas", values: [3, 4, 4] }],
};
const STACKED: ChartOf<"stacked"> = {
  type: "chart", kind: "stacked", title: "Checks by day", categories: ["Mon", "Tue"],
  series: [{ label: "Passed", values: [9, 7], tone: "ok" }, { label: "Failed", values: [1, 2], tone: "danger" }],
};
const AREA: ChartOf<"area"> = {
  type: "chart", kind: "area", title: "Test coverage", unit: "%", max: 100, x: ["v1", "v2", "v3"], series: [{ label: "Lines", values: [71, 78, 84] }],
};
const DONUT: ChartOf<"donut"> = {
  type: "chart", kind: "donut", title: "Time by kind of work", unit: "h",
  series: [{ label: "Features", value: 14, link: { url: "https://example.com/features" } }, { label: "Repairs", value: 6 }],
};
const SCATTER: ChartOf<"scatter"> = {
  type: "chart", kind: "scatter", title: "Size and review time", xLabel: "Changed lines", yLabel: "Hours",
  series: [{ label: "Merged", points: [{ x: 40, y: 2, label: "Fix login", link: { to: "item-3" } }, { x: 310, y: 9 }] }],
};
const COMBINED: ChartOf<"combined"> = {
  type: "chart", kind: "combined", title: "Opened and merged", x: ["W1", "W2"],
  series: [{ label: "Opened", as: "bar", values: [12, 9] }, { label: "Merged", as: "line", values: [10, 11] }],
};

describe("a chart block in ChartFn's format", () => {
  it.each([
    [BAR, {
      type: "bar",
      data: {
        dimensions: ["Command line", "Docs"],
        series: [{ values: [12, 3], previous: [10, null], texts: ["12 PRs · was 10", "3 PRs"], colors: [accent, tones.neutral] }],
      },
      options: { orientation: "horizontal", valueLabels: true, axes: { y: { min: 0, max: 20 } }, ...always },
    }],
    [LINE, {
      type: "line",
      data: {
        dimensions: ["Mon", "Tue", "Wed"],
        series: [
          { name: "Bugs", values: [8, 6, 5], texts: ["8", "6", "5"], color: tones.danger, pattern: "solid" },
          { name: "Ideas", values: [3, 4, 4], texts: ["3", "4", "4"], color: ok, pattern: "solid" },
        ],
      },
      options: always,
    }],
    [STACKED, {
      type: "bar",
      data: {
        dimensions: ["Mon", "Tue"], totals: ["10", "9"],
        series: [
          { name: "Passed", values: [9, 7], texts: ["9", "7"], color: tones.ok, pattern: "solid" },
          { name: "Failed", values: [1, 2], texts: ["1", "2"], color: tones.danger, pattern: "solid" },
        ],
      },
      options: { stacked: true, ...always },
    }],
    [AREA, {
      type: "area",
      data: { dimensions: ["v1", "v2", "v3"], series: [{ name: "Lines", values: [71, 78, 84], texts: ["71 %", "78 %", "84 %"], color: accent, pattern: "solid" }] },
      options: { axes: { y: { label: "%", min: 0, max: 100 } }, ...always },
    }],
    ...(["donut", "pie"] as const).map((kind) => [{ ...DONUT, kind }, {
      type: kind,
      data: { dimensions: ["Features", "Repairs"], series: [{ values: [14, 6], texts: ["14 h", "6 h"], colors: [accent, ok], patterns: ["solid", "solid"] }] },
      options: { valueLabels: true, ...always },
    }] as const),
    [SCATTER, {
      type: "scatter",
      data: { series: [{ name: "Merged", x: [40, 310], values: [2, 9], labels: ["Fix login", "310, 9"], texts: ["40, 2", "310, 9"], color: accent, pattern: "solid" }] },
      options: { axes: { x: { label: "Changed lines", type: "linear" }, y: { label: "Hours" } }, ...always },
    }],
    [COMBINED, {
      type: "combo",
      data: {
        dimensions: ["W1", "W2"],
        series: [
          { name: "Opened", type: "bar", values: [12, 9], texts: ["12", "9"], color: accent, pattern: "solid" },
          { name: "Merged", type: "line", values: [10, 11], texts: ["10", "11"], color: ok, pattern: "solid" },
        ],
      },
      options: always,
    }],
  ] as [DrawnChart, unknown][])("is the worked example of its kind: %#", (block, expected) => {
    expect(page(block)).toEqual(expected);
    // An export has no pointer, so a picture differs only in its options.
    expect(chartSpec(block, colours, false).data).toEqual(page(block).data);
    expect(chartSpec(block, colours, false).options).toMatchObject({ tooltip: false });
  });

  it("starts a fixed scale at zero only when no value lies below", () => {
    const y = (block: DrawnChart) => page(block).options!.axes!.y;
    expect(y({ ...LINE, max: 10 })).toEqual({ min: 0, max: 10 });
    expect(y({ ...LINE, max: 10, series: [{ label: "a", values: [1, -2, 3] }] })).toEqual({ max: 10 });
    expect(y({ ...BAR, series: [{ label: "a", value: 1, prev: -1 }] })).toEqual({ max: 20 });
    expect(y({ ...STACKED, max: 12 })).toEqual({ min: 0, max: 12 });
    expect(y({ ...COMBINED, max: 12 })).toEqual({ min: 0, max: 12 });
  });

  it("has the unit in every text, and on the value axis where no text stands beside the marks", () => {
    expect(page({ ...STACKED, unit: "runs" }).data.totals).toEqual(["10 runs", "9 runs"]);
    expect(page({ ...LINE, unit: "h", max: 9 }).options!.axes!.y).toEqual({ label: "h", min: 0, max: 9 });
    expect([page(BAR).options!.axes!.y!.label, page(DONUT).options!.axes, page(LINE).options!.axes]).toEqual([undefined, undefined, undefined]);
    for (const block of [{ ...STACKED, unit: "h" }, { ...COMBINED, unit: "h" }, { ...LINE, unit: "h" }]) {
      expect(page(block).options!.axes).toEqual({ y: { label: "h" } });
      expect(page(block).data.series.flatMap((series) => series.texts as string[])).toEqual(block.series.flatMap((series) => series.values.map((value) => withUnit(value, "h"))));
    }
  });

  it("leaves a colour to the tone that has it while others are free", () => {
    const slices = (["warn", undefined, undefined, "warn", "ok"] as const).map((tone, index) => ({ label: `s${index}`, value: 1, ...(tone ? { tone } : {}) }));
    const { colors, patterns } = page({ ...DONUT, series: slices }).data.series[0]!;
    expect(colors).toEqual([warn, accent, later, warn, ok]);
    expect(patterns).toEqual(["solid", "solid", "solid", "dashed", "solid"]);
  });

  it("gives a repeated palette colour the next pattern", () => {
    const block: DrawnChart = { ...LINE, x: ["Mon"], series: Array.from({ length: 17 }, (_, index) => ({ label: `s${index}`, values: [index] })) };
    const { series } = page(block).data;
    expect(series.slice(0, 5).map((one) => [one.color, one.pattern])).toEqual([[accent, "solid"], [ok, "solid"], [warn, "solid"], [later, "solid"], [accent, "dashed"]]);
    expect([series[8]!.pattern, series[12]!.pattern, series[16]!.pattern]).toEqual(["dotted", "dash-dot", "solid"]);
  });
});

describe("a chart with hidden entries", () => {
  it("keeps the colours and patterns of the others and adds up only what is shown", () => {
    const block: DrawnChart = { ...STACKED, series: Array.from({ length: 6 }, (_, index) => ({ label: `s${index}`, values: [index, 1] })) };
    const { data } = page(block, [1, 4]);
    expect(data.series.map((one) => [one.name, one.color, one.pattern])).toEqual([["s1", ok, "solid"], ["s4", accent, "dashed"]]);
    expect(data.totals).toEqual(["5", "2"]);
    expect(page(COMBINED, [1]).data.series.map((one) => one.type)).toEqual(["line"]);
  });

  it("keeps each slice's label, colour and link together", () => {
    const { data } = page(DONUT, [1]);
    expect([data.dimensions, data.series[0]!.values, data.series[0]!.colors]).toEqual([["Repairs"], [6], [ok]]);
    expect(toBlock(DONUT, [1], { seriesIndex: 0, dataIndex: 0 })).toEqual({ seriesIndex: 0, dataIndex: 1 });
    expect(toDrawing(DONUT, [1], { seriesIndex: 0, dataIndex: 1 })).toEqual({ seriesIndex: 0, dataIndex: 0 });
    expect(toDrawing(DONUT, [1], { seriesIndex: 0, dataIndex: 0 })).toBeUndefined();
  });

  it("finds a point's series by its place in the block", () => {
    const block: DrawnChart = { ...SCATTER, series: [{ label: "Open", points: [{ x: 1, y: 1 }] }, ...SCATTER.series] };
    const mark = toBlock(block, [1], { seriesIndex: 0, dataIndex: 0 });
    expect(linkAt(block, mark.seriesIndex, mark.dataIndex)).toEqual({ to: "item-3" });
    expect(toDrawing(block, [1], mark)).toEqual({ seriesIndex: 0, dataIndex: 0 });
  });

  it("must have something left to show", () => {
    expect([showsData(LINE, [1]), showsData(LINE, [])]).toEqual([true, false]);
    expect(showsData({ ...DONUT, series: [{ label: "a", value: 0 }, { label: "b", value: 1 }] }, [0])).toBe(false);
  });
});

describe("a chart's links and legend", () => {
  it("links bars, slices and points, and nothing else", () => {
    expect([linkAt(BAR, 0, 0), linkAt(BAR, 0, 1), linkAt(DONUT, 0, 0), linkAt(SCATTER, 0, 0), linkAt(SCATTER, 0, 1), linkAt(SCATTER, 7, 0)])
      .toEqual([{ to: "cli-report" }, undefined, { url: "https://example.com/features" }, { to: "item-3" }, undefined, undefined]);
    for (const block of [LINE, STACKED, AREA, COMBINED]) expect(linkAt(block, 0, 0)).toBeUndefined();
  });

  it("marks each series the way it is drawn", () => {
    expect(legendOf(BAR)).toEqual([]);
    expect(legendOf(COMBINED).map((entry) => entry.mark)).toEqual(["fill", "line"]);
    expect(legendOf({ ...COMBINED, series: [{ label: "Waiting", as: "area", values: [1, 2] }] })[0]!.mark).toBe("area");
    expect([LINE, AREA, SCATTER, DONUT].map((block) => legendOf(block)[0]!.mark)).toEqual(["line", "area", "point", "fill"]);
    expect(legendOf(STACKED)).toEqual([
      { label: "Passed", colour: "var(--dp-ok)", pattern: "solid", mark: "fill", sum: "16" },
      { label: "Failed", colour: "var(--dp-danger)", pattern: "solid", mark: "fill", sum: "3" },
    ]);
  });

  it("shows the value of each slice, and says when a series has no points", () => {
    expect(legendOf(DONUT).map((entry) => entry.sum)).toEqual(["14 h", "6 h"]);
    expect(legendOf({ ...SCATTER, series: [...SCATTER.series, { label: "Open", points: [] }] }).map((entry) => entry.sum)).toEqual([undefined, "no points"]);
  });
});

describe("a chart's size", () => {
  it("reserves a fixed height when the renderer does not supply one", () => {
    expect([defaultChartHeight(), defaultChartHeight(true)]).toEqual([260, 220]);
  });

  it("can be zoomed only with many points, and only in the page", () => {
    const x = (count: number) => Array.from({ length: count }, (_, index) => `d${index}`);
    const values = (count: number) => [{ label: "a", as: "bar" as const, values: Array<number>(count).fill(1) }];
    const long = (count: number) => [
      ...(["line", "area", "combined"] as const).map((kind) => ({ type: "chart", kind, title: "Long", x: x(count), series: values(count) }) as DrawnChart),
      { type: "chart", kind: "stacked", title: "Long", categories: x(count), series: values(count) } as DrawnChart,
    ];
    const points = (count: number): DrawnChart => ({ ...SCATTER, series: [{ label: "a", points: Array.from({ length: count }, (_, index) => ({ x: index, y: 1 })) }] });
    const bars: DrawnChart = { type: "chart", kind: "bar", title: "Long", series: x(100).map((label) => ({ label, value: 1 })) };
    for (const [blocks, expected] of [[[...long(40), points(200), bars, DONUT], undefined], [[...long(41), points(201)], true]] as const) {
      for (const block of blocks) {
        expect(page(block).options!.zoom, block.kind).toBe(expected);
        expect(zooms(block)).toBe(expected ?? false);
        expect(chartSpec(block, colours, false).options!.zoom).toBeUndefined();
      }
    }
  });
});
