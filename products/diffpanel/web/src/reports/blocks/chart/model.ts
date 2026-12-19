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

export const fmt = (value: number): string => value.toLocaleString("en-GB");
const withUnit = (value: number, unit: string | undefined) => (unit ? `${fmt(value)} ${unit}` : fmt(value));
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** A share of `max` as a percentage in 0..100; a zero or negative max gives 0. */
export const share = (value: number, max: number): number => (max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0);

/** The largest bar or previous value, so both read on one scale. */
export const barMax = (chart: ChartOf<"bar">): number => Math.max(0, ...chart.series.map((s) => Math.max(s.value, s.prev ?? 0)));

/** Category totals of a stacked chart. Negative parts count as zero, as they are not drawn. */
export const stackTotals = (chart: ChartOf<"stacked">): number[] =>
  chart.categories.map((_, index) => sum(chart.series.map((s) => Math.max(0, s.values[index] ?? 0))));

/** The value range a line chart draws: from zero (or the lowest value) to a rounded-up top. */
export function lineRange(chart: ChartOf<"line">): { min: number; max: number } {
  const values = chart.series.flatMap((s) => s.values);
  const min = Math.min(0, ...values);
  const top = Math.max(0, ...values);
  const max = top === min ? min + 1 : top > 5 ? Math.ceil(top / 5) * 5 : top;
  return { min, max };
}

/** Minutes since midnight of an `HH:MM` time. */
export const minutes = (time: string): number => {
  const [hours, mins] = time.split(":").map(Number);
  return hours! * 60 + mins!;
};

/** Where a run sits along a timeline's day, as a percentage clamped to the drawn span. */
export const timelineAt = (chart: ChartOf<"timeline">, time: string): number => {
  const start = minutes(chart.from);
  return share(minutes(time) - start, Math.max(1, minutes(chart.to) - start));
};

/** The whole hours inside a timeline's span, for its axis. */
export function timelineTicks(chart: ChartOf<"timeline">): string[] {
  const ticks: string[] = [];
  for (let at = Math.ceil(minutes(chart.from) / 60) * 60; at <= minutes(chart.to); at += 60) {
    ticks.push(`${String(at / 60).padStart(2, "0")}:00`);
  }
  return ticks;
}

/**
 * Node layers by depth from the roots (nodes with no incoming edge), breadth first. A node is placed once, at its
 * first depth, so cycles end; nodes no root reaches go in the first layer. Edges back to an earlier layer stay as-is.
 */
export function graphLayers(chart: ChartOf<"graph">): string[][] {
  const next = new Map<string, string[]>();
  for (const edge of chart.edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  const targets = new Set(chart.edges.map((edge) => edge.to));
  const depth = new Map<string, number>();
  const queue = chart.nodes.filter((node) => !targets.has(node.id)).map((node) => node.id);
  for (const id of queue) depth.set(id, 0);
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head]!;
    for (const to of next.get(id) ?? []) {
      if (depth.has(to)) continue;
      depth.set(to, depth.get(id)! + 1);
      queue.push(to);
    }
  }
  const layers: string[][] = [];
  for (const node of chart.nodes) (layers[depth.get(node.id) ?? 0] ??= []).push(node.id);
  return layers.filter((layer) => layer !== undefined);
}

const runWord = (status: ChartOf<"timeline">["rows"][number]["status"]) => runLabel(status).toLowerCase();

/** The chart's values as plain lines, for screen readers and anyone the drawing does not serve. */
export function chartText(chart: ChartBlock): string[] {
  switch (chart.kind) {
    case "bar":
      return chart.series.map((s) => `${s.label}: ${withUnit(s.value, chart.unit)}${s.prev === undefined ? "" : `, previously ${withUnit(s.prev, chart.unit)}`}`);
    case "line":
      return chart.series.map((s) => `${s.label}: ${chart.x.map((x, index) => `${x} ${fmt(s.values[index]!)}`).join(", ")}`);
    case "stacked": {
      const totals = stackTotals(chart);
      return chart.categories.map((category, index) =>
        `${category}: ${fmt(totals[index]!)} in all (${chart.series.map((s) => `${s.label} ${fmt(s.values[index]!)}`).join(", ")})`);
    }
    case "timeline":
      return chart.rows.map((row) => `${row.label}: ${runWord(row.status)} at ${row.time}`);
    case "graph": {
      const labels = new Map(chart.nodes.map((node) => [node.id, node.label]));
      return graphLayers(chart).flatMap((layer, index) => layer.map((id) => {
        const node = chart.nodes.find((entry) => entry.id === id)!;
        const to = chart.edges.filter((edge) => edge.from === id).map((edge) => labels.get(edge.to)!);
        const name = node.sub ? `${node.label} (${node.sub})` : node.label;
        return `${name}, layer ${index + 1}${to.length ? `, leads to ${to.join(", ")}` : ""}`;
      }));
    }
  }
}
