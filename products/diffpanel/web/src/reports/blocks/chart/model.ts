import type { ReportBlock } from "diffpanel";
import { runLabel, type Tone } from "../../model";
import { CHART_PALETTE, CHART_TONES } from "./theme";

// Chart geometry and text alternatives. Pure functions over the validated block, so the components only draw.

export type ChartBlock = Extract<ReportBlock, { type: "chart" }>;
export type ChartOf<K extends ChartBlock["kind"]> = Extract<ChartBlock, { kind: K }>;
/** The kinds ChartFn draws. Timelines and graphs are drawn by Diffpanel itself. */
export type DrawnChart = Exclude<ChartBlock, { kind: "timeline" | "graph" }>;
export const isDrawnChart = (block: ChartBlock): block is DrawnChart => block.kind !== "timeline" && block.kind !== "graph";

type Toned = readonly { tone?: Tone | undefined }[];

/**
 * The place in the palette of each series or slice without a tone: its position, or the first colour nobody has when the
 * tone of another one took that colour. When none is free it keeps its own.
 */
export function palettePlaces(series: Toned): number[] {
  const places = CHART_PALETTE.length;
  const byTone = new Set<string>(series.flatMap(({ tone }) => (tone ? [CHART_TONES[tone]] : [])));
  const taken = new Set(series.flatMap(({ tone }, index) => (tone ? [] : [index % places])));
  return series.map(({ tone }, index) => {
    const own = index % places;
    if (tone || !byTone.has(CHART_PALETTE[own]!)) return own;
    const free = CHART_PALETTE.findIndex((name, place) => !byTone.has(name) && !taken.has(place));
    if (free < 0) return own;
    taken.add(free);
    return free;
  });
}

/** The colour of a series or slice as a style: its tone when it has one, else the palette by its place. */
export const colour = (tone: Tone | undefined, index: number): string => `var(${tone ? CHART_TONES[tone] : CHART_PALETTE[index % CHART_PALETTE.length]!})`;

/** For each series, how many earlier ones have the same colour, whether by tone or by place. */
export function repeats(series: Toned): number[] {
  const places = palettePlaces(series);
  const taken = new Map<string, number>();
  return series.map(({ tone }, index) => {
    const own = colour(tone, places[index]!);
    const before = taken.get(own) ?? 0;
    taken.set(own, before + 1);
    return before;
  });
}

const WHOLE = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 3 });
const SMALL = new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 3 });
/** A value as text; a value under one keeps its significant digits rather than reading as 0. */
export const fmt = (value: number | bigint): string => (typeof value === "number" && value !== 0 && Math.abs(value) < 1 ? SMALL : WHOLE).format(value);
export const withUnit = (value: number | bigint, unit: string | undefined) => (unit ? `${fmt(value)} ${unit}` : fmt(value));

/** The lowest and highest of `values` and zero, without spreading (a long series would overflow the call stack). */
export function extent(values: Iterable<number>): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
}

/**
 * The sum of `values` as written in decimals, so 0.1 + 0.2 - 0.3 is 0. A sum too large for a number is a whole bigint.
 * A sum below one trillionth of the largest value, by absolute value, is 0: values a report computed, such as
 * -(0.1 + 0.2), carry rounding errors of that size.
 */
export function sum(values: readonly number[]): number | bigint {
  const parts = values.map((value) => {
    const [digits, exponent] = value.toExponential().split("e") as [string, string];
    const [whole, fraction = ""] = digits.split(".") as [string, string?];
    return { digits: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
  });
  const { min: power } = extent(parts.map((part) => part.power));
  const total = parts.reduce((so, part) => so + part.digits * 10n ** BigInt(part.power - power), 0n);
  const value = Number(`${total}e${power}`);
  if (Math.abs(value) < extent(values.map(Math.abs)).max * 1e-12) return 0;
  return Number.isFinite(value) ? value : total / 10n ** BigInt(-power);
}

/** Widths of characters in parts of the font size. ChartFn cuts text by the same estimate, so none of these may be less than its own. */
const WIDTHS: readonly (readonly [RegExp, number])[] = [
  [/^[.,:;'|!iIjl\u00b7]$/, 0.36], [/^[\s()[\]{}/\\"`ftr*^-]$/, 0.45], [/^[mw%]$/, 0.98], [/^[MW@\u2014\u2026]$/, 1.05],
  [/^[\p{Lu}&+=<>~#]$/u, 0.8], [/^[\u0020-\u10ff\u2000-\u20ff]$/, 0.66],
];
/** The estimated width of chart text, on the wide side. */
export function textWidth(text: string, size: number): number {
  let width = 0;
  for (const char of text) width += WIDTHS.find(([kind]) => kind.test(char))?.[1] ?? 1.3; // The rest is wide, such as CJK and emoji.
  return width * size;
}

/** A share of `max` as a percentage in 0..100; a zero or negative max gives 0. */
export const share = (value: number, max: number): number => (max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0);

/** Whether the chart has any value to draw. */
export function hasData(chart: ChartBlock): boolean {
  switch (chart.kind) {
    case "bar": return chart.series.length > 0;
    case "line":
    case "area":
    case "combined": return chart.x.length > 0 && chart.series.length > 0;
    case "stacked": return chart.categories.length > 0 && chart.series.length > 0;
    case "pie":
    case "donut": return chart.series.some((slice) => slice.value > 0);
    case "scatter": return chart.series.some((series) => series.points.length > 0);
    case "timeline": return chart.rows.length > 0;
    case "graph": return chart.nodes.length > 0;
  }
}

/** The signed total of each category of a stacked chart. */
export const stackTotals = (chart: Pick<ChartOf<"stacked">, "categories" | "series">): (number | bigint)[] =>
  chart.categories.map((_, index) => sum(chart.series.map((series) => series.values[index]!)));

/** Minutes since midnight of an `HH:MM` time. */
export const minutes = (time: string): number => {
  const [hours, mins] = time.split(":").map(Number);
  return hours! * 60 + mins!;
};

/**
 * A timeline's span in minutes. A `to` at or before `from` runs past midnight into the next day, and run times before
 * `from` then belong to that next day.
 */
export function timelineSpan(chart: ChartOf<"timeline">): { start: number; end: number; at: (time: string) => number } {
  const start = minutes(chart.from);
  const overnight = minutes(chart.to) <= start;
  const end = minutes(chart.to) + (overnight ? 1440 : 0);
  return { start, end, at: (time) => minutes(time) + (overnight && minutes(time) < start ? 1440 : 0) };
}

/** Whether a run's time falls inside the timeline's span. */
export const timelineInside = (chart: ChartOf<"timeline">, time: string): boolean => {
  const span = timelineSpan(chart);
  return span.at(time) >= span.start && span.at(time) <= span.end;
};

/**
 * Where a run sits along a timeline's span, as a percentage. A run outside the span sits at its nearer end. Overnight,
 * that is the nearer one by the clock: 21:55 is just before a window from 22:00 to 02:00, not almost a day after it.
 */
export const timelineAt = (chart: ChartOf<"timeline">, time: string): number => {
  const span = timelineSpan(chart);
  if (span.end >= 1440 && !timelineInside(chart, time) && span.start - minutes(time) < minutes(time) - minutes(chart.to)) return 0;
  return share(span.at(time) - span.start, span.end - span.start);
};

/** A timeline's window in words. */
export const timelineWindow = (chart: ChartOf<"timeline">): string =>
  `${chart.from} to ${chart.to}${timelineSpan(chart).end >= 1440 ? " the next day" : ""}`;

const TICK_STEPS = [1, 2, 3, 4, 6, 12];
/**
 * Whole hours along a timeline's axis, at most six, each with its place in percent. A span with no whole hour in it
 * labels its two ends instead.
 */
export function timelineTicks(chart: ChartOf<"timeline">): { label: string; at: number }[] {
  const { start, end } = timelineSpan(chart);
  const step = (TICK_STEPS.find((hours) => (end - start) / (hours * 60) < 6) ?? 24) * 60;
  const ticks: { label: string; at: number }[] = [];
  for (let at = Math.ceil(start / step) * step; at <= end; at += step) {
    ticks.push({ label: `${String((at / 60) % 24).padStart(2, "0")}:00`, at: share(at - start, end - start) });
  }
  return ticks.length > 0 ? ticks : [{ label: chart.from, at: 0 }, { label: chart.to, at: 100 }];
}

/**
 * Node layers for a graph. A depth-first walk from the roots (nodes with no incoming edge but their own), then from
 * any node still unvisited, finds the back edges that close cycles; without them each node sits one layer past its
 * deepest predecessor, so every other edge points forward. Back edges and self-loops are drawn as-is.
 */
export function graphLayout(chart: ChartOf<"graph">): { layers: string[][]; back: Set<number> } {
  const out = new Map<string, number[]>();
  chart.edges.forEach((edge, index) => {
    const list = out.get(edge.from);
    if (list) list.push(index);
    else out.set(edge.from, [index]);
  });
  const targets = new Set(chart.edges.filter((edge) => edge.from !== edge.to).map((edge) => edge.to));
  const back = new Set<number>();
  const state = new Map<string, "open" | "done">();
  const walk = (root: string) => {
    if (state.has(root)) return;
    state.set(root, "open");
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const index = out.get(top.id)?.[top.next];
      if (index === undefined) {
        state.set(top.id, "done");
        stack.pop();
        continue;
      }
      top.next += 1;
      const to = chart.edges[index]!.to;
      if (state.get(to) === "open") back.add(index);
      else if (!state.has(to)) {
        state.set(to, "open");
        stack.push({ id: to, next: 0 });
      }
    }
  };
  for (const node of chart.nodes) if (!targets.has(node.id)) walk(node.id);
  for (const node of chart.nodes) walk(node.id);

  // Longest path over the forward edges, in topological order.
  const depth = new Map(chart.nodes.map((node) => [node.id, 0]));
  const waiting = new Map(chart.nodes.map((node) => [node.id, 0]));
  chart.edges.forEach((edge, index) => { if (!back.has(index)) waiting.set(edge.to, waiting.get(edge.to)! + 1); });
  const ready = chart.nodes.filter((node) => waiting.get(node.id) === 0).map((node) => node.id);
  for (let head = 0; head < ready.length; head += 1) {
    const id = ready[head]!;
    for (const index of out.get(id) ?? []) {
      if (back.has(index)) continue;
      const to = chart.edges[index]!.to;
      depth.set(to, Math.max(depth.get(to)!, depth.get(id)! + 1));
      waiting.set(to, waiting.get(to)! - 1);
      if (waiting.get(to) === 0) ready.push(to);
    }
  }
  const layers: string[][] = [];
  for (const node of chart.nodes) (layers[depth.get(node.id)!] ??= []).push(node.id);
  return { layers: layers.filter((layer) => layer !== undefined), back };
}

const runWord = (status: ChartOf<"timeline">["rows"][number]["status"]) => runLabel(status).toLowerCase();

/** Stands for the values of a scatter series that has none. */
export const NO_POINTS = "no points";

/** A bar, slice or point by its place in the block. The bars and the slices of a chart are one series. */
export interface Mark {
  seriesIndex: number;
  dataIndex: number;
}
/** One line of a chart's value list, with its mark when the line is about a single one. */
export interface ChartRow {
  label: string;
  value?: string;
  mark?: Mark;
}

/** The fixed end of a chart's scale in words. */
export const scaleEnd = (chart: DrawnChart): string | undefined =>
  "max" in chart && chart.max !== undefined ? `Scale ends at ${withUnit(chart.max, chart.unit)}` : undefined;

/** Every value of a chart, below the fixed end of its scale. */
export function chartRows(chart: DrawnChart): ChartRow[] {
  if (chart.kind !== "pie" && chart.kind !== "donut" && !hasData(chart)) return [];
  const end = scaleEnd(chart);
  return end === undefined ? valueRows(chart) : [{ label: end }, ...valueRows(chart)];
}

function valueRows(chart: DrawnChart): ChartRow[] {
  switch (chart.kind) {
    case "bar":
      return chart.series.map((s, dataIndex) => ({
        label: s.label,
        value: `${withUnit(s.value, chart.unit)}${s.prev === undefined ? "" : `, previously ${withUnit(s.prev, chart.unit)}`}`,
        mark: { seriesIndex: 0, dataIndex },
      }));
    case "pie":
    case "donut":
      return chart.series.map((s, dataIndex) => ({ label: s.label, value: withUnit(s.value, chart.unit), mark: { seriesIndex: 0, dataIndex } }));
    case "line":
    case "area":
    case "combined":
      return chart.series.map((s) => ({ label: s.label, value: chart.x.map((x, index) => `${x} ${withUnit(s.values[index]!, chart.unit)}`).join(", ") }));
    case "stacked": {
      const totals = stackTotals(chart);
      return [
        ...chart.categories.map((category, index) => ({
          label: category,
          value: `${withUnit(totals[index]!, chart.unit)} in all (${chart.series.map((s) => `${s.label} ${withUnit(s.values[index]!, chart.unit)}`).join(", ")})`,
        })),
        ...chart.series.map((s) => ({ label: `Sum of ${s.label}`, value: withUnit(sum(s.values), chart.unit) })),
      ];
    }
    case "scatter":
      return chart.series.flatMap((s, seriesIndex): ChartRow[] => (s.points.length === 0 ? [{ label: s.label, value: NO_POINTS }] : s.points.map((point, dataIndex) => ({
        label: point.label === undefined ? s.label : `${s.label}, ${point.label}`,
        value: `${chart.xLabel ?? "x"} ${fmt(point.x)}, ${chart.yLabel ?? "y"} ${fmt(point.y)}`,
        mark: { seriesIndex, dataIndex },
      }))));
  }
}

/** The chart's values as plain lines, for anyone the drawing does not serve. */
export function chartText(chart: ChartBlock): string[] {
  if (isDrawnChart(chart)) return chartRows(chart).map(({ label, value }) => (value === undefined ? label : `${label}: ${value}`));
  if (!hasData(chart)) return [];
  switch (chart.kind) {
    case "timeline": {
      const rows = chart.rows.map((row) => `${row.label}: ${runWord(row.status)} at ${row.time}${timelineInside(chart, row.time) ? "" : ", outside the window"}`);
      // Times past midnight need the window to make sense. The chart's frame names every window.
      return timelineSpan(chart).end >= 1440 ? [`Window: ${timelineWindow(chart)}`, ...rows] : rows;
    }
    case "graph": {
      const labels = new Map(chart.nodes.map((node) => [node.id, node.label]));
      const nodes = new Map(chart.nodes.map((node) => [node.id, node]));
      const to = new Map<string, string[]>();
      for (const edge of chart.edges) {
        const list = to.get(edge.from);
        if (list) list.push(labels.get(edge.to)!);
        else to.set(edge.from, [labels.get(edge.to)!]);
      }
      return graphLayout(chart).layers.flatMap((layer, index) => layer.map((id) => {
        const node = nodes.get(id)!;
        const next = to.get(id) ?? [];
        const name = node.sub ? `${node.label} (${node.sub})` : node.label;
        return `${name}, layer ${index + 1}${next.length ? `, leads to ${next.join(", ")}` : ""}`;
      }));
    }
  }
}
