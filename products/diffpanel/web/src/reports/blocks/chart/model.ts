import type { ReportBlock } from "diffpanel";
import { runLabel, type Tone } from "../../model";

// Chart geometry and text alternatives. Pure functions over the validated block, so the components only draw.

export type ChartBlock = Extract<ReportBlock, { type: "chart" }>;
export type ChartOf<K extends ChartBlock["kind"]> = Extract<ChartBlock, { kind: K }>;

const TONES: Record<Tone, string> = {
  danger: "var(--dp-danger)", warn: "var(--dp-warn)", info: "var(--dp-accent)", ok: "var(--dp-ok)", neutral: "var(--dp-faint)",
};
const PALETTE = ["var(--dp-accent)", "var(--dp-ok)", "var(--dp-warn)", "var(--dp-later)"];
/** A series' colour: its tone when it has one, else the palette by position. */
export const colour = (tone: Tone | undefined, index: number): string => (tone ? TONES[tone] : PALETTE[index % PALETTE.length]!);

const WHOLE = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 3 });
const SMALL = new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 3 });
/** A value as text; a value under one keeps its significant digits rather than reading as 0. */
export const fmt = (value: number): string => (value !== 0 && Math.abs(value) < 1 ? SMALL : WHOLE).format(value);
const withUnit = (value: number, unit: string | undefined) => (unit ? `${fmt(value)} ${unit}` : fmt(value));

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

/** A share of `max` as a percentage in 0..100; a zero or negative max gives 0. */
export const share = (value: number, max: number): number => (max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0);

/** Whether the chart has any value to draw. */
export function hasData(chart: ChartBlock): boolean {
  switch (chart.kind) {
    case "bar": return chart.series.length > 0;
    case "line": return chart.x.length > 0 && chart.series.length > 0;
    case "stacked": return chart.categories.length > 0 && chart.series.length > 0;
    case "timeline": return chart.rows.length > 0;
    case "graph": return chart.nodes.length > 0;
  }
}

/**
 * A bar chart's scale: one signed axis for every value and previous value, with zero inside it. `span` gives a
 * value's bar as a left edge and a width, in percent; a zero value has no width.
 */
export function barScale(chart: ChartOf<"bar">): { zero: number; span: (value: number) => { x: number; width: number } } {
  const { min, max } = extent(chart.series.flatMap((s) => (s.prev === undefined ? [s.value] : [s.value, s.prev])));
  const range = max - min || 1;
  const at = (value: number) => ((value - min) / range) * 100;
  const zero = at(0);
  return {
    zero,
    span: (value) => {
      if (value === 0) return { x: zero, width: 0 };
      // A tiny value keeps a visible sliver, but never past the track's ends.
      const width = Math.max(0.6, Math.abs(at(value) - zero));
      if (value > 0) return { x: zero, width: Math.min(width, 100 - zero) };
      const x = Math.max(0, zero - width);
      return { x, width: zero - x };
    },
  };
}

/** A stacked chart's columns: positive parts stack up from zero, negative parts down, and the total is signed. */
export function stackColumns(chart: ChartOf<"stacked">) {
  const columns = chart.categories.map((category, index) => {
    let up = 0;
    let down = 0;
    const parts = chart.series.map((series, si) => {
      const value = series.values[index]!;
      const start = value >= 0 ? up : down;
      if (value >= 0) up += value;
      else down += value;
      return { si, label: series.label, value, from: start, to: start + value };
    });
    return { category, total: up + down, up, down, parts };
  });
  return { columns, ...extent(columns.flatMap((column) => [column.up, column.down])) };
}

/** The value range a line chart draws: from zero (or the lowest value) to a rounded-up top. */
export function lineRange(chart: ChartOf<"line">): { min: number; max: number } {
  const { min, max: top } = extent(chart.series.flatMap((s) => s.values));
  const max = top === min ? min + 1 : top > 5 ? Math.ceil(top / 5) * 5 : top;
  return { min, max };
}

/** The space left of a line chart's drawing area, so the longest of its axis numbers, up to 31 characters, shows in full. */
export function lineLeft(ticks: readonly number[]): number {
  const longest = Math.max(...ticks.map((value) => fmt(value).length));
  return longest <= 5 ? 34 : Math.min(200, 10 + 6 * longest);
}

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

/** Where a run sits along a timeline's span, as a percentage clamped to the drawn span. */
export const timelineAt = (chart: ChartOf<"timeline">, time: string): number => {
  const span = timelineSpan(chart);
  return share(span.at(time) - span.start, span.end - span.start);
};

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

/** The chart's values as plain lines, for screen readers and anyone the drawing does not serve. */
export function chartText(chart: ChartBlock): string[] {
  if (!hasData(chart)) return [];
  switch (chart.kind) {
    case "bar":
      return chart.series.map((s) => `${s.label}: ${withUnit(s.value, chart.unit)}${s.prev === undefined ? "" : `, previously ${withUnit(s.prev, chart.unit)}`}`);
    case "line":
      return chart.series.map((s) => `${s.label}: ${chart.x.map((x, index) => `${x} ${fmt(s.values[index]!)}`).join(", ")}`);
    case "stacked":
      return stackColumns(chart).columns.map((column) =>
        `${column.category}: ${fmt(column.total)} in all (${column.parts.map((part) => `${part.label} ${fmt(part.value)}`).join(", ")})`);
    case "timeline":
      return chart.rows.map((row) => `${row.label}: ${runWord(row.status)} at ${row.time}${timelineInside(chart, row.time) ? "" : ", outside the window"}`);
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
