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

/** For each series, how many earlier series without a tone already took its palette colour; a series with a tone has none. */
export function repeats(series: readonly { tone?: Tone | undefined }[]): number[] {
  const taken = PALETTE.map(() => 0);
  return series.map(({ tone }, index) => (tone ? 0 : taken[index % PALETTE.length]!++));
}

/** The dash pattern of a line whose colour is repeated: one long dash, with one more short dash per further repeat. */
export const dash = (repeat: number): string | undefined => (repeat > 0 ? `8 3${" 2 3".repeat(repeat - 1)}` : undefined);

/**
 * The stripes of a fill whose colour is repeated: three directions, then the same three further apart. None runs level,
 * because a level stripe can cover the whole of a thin segment.
 */
export const stripes = (repeat: number): { size: number; angle: number } => ({ size: 5 + 3 * Math.floor((repeat - 1) / 3), angle: [45, 0, 135][(repeat - 1) % 3]! });

const WHOLE = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 3 });
const SMALL = new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 3 });
/** A value as text; a value under one keeps its significant digits rather than reading as 0. */
export const fmt = (value: number | bigint): string => (typeof value === "number" && value !== 0 && Math.abs(value) < 1 ? SMALL : WHOLE).format(value);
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

/** Where `value` sits between `start` (0) and `end` (1), also when the distance between them is too large for a number. */
export function place(value: number, start: number, end: number): number {
  if (start === end) return 0;
  const range = end - start;
  return Number.isFinite(range) ? (value - start) / range : (value / 2 - start / 2) / (end / 2 - start / 2);
}

/** Whether `total`, the exact sum of `values`, is only the rounding error of the values a report computed. */
function isResidue(total: number, values: readonly number[]): boolean {
  const bound = (parts: readonly number[]) => parts.reduce((so, part) => so + Math.abs(part) * (Number.EPSILON / 4) * parts.length, 0);
  if (Math.abs(total) > bound(values)) return false;
  // Equal and opposite values cancel exactly, so only the others can leave an error.
  const net = new Map<number, number>();
  for (const value of values) net.set(Math.abs(value), (net.get(Math.abs(value)) ?? 0) + Math.sign(value));
  const rest = values.filter((value) => net.get(Math.abs(value)) !== 0);
  // Only a fraction with many digits can carry an error.
  const computed = rest.filter((value) => !Number.isInteger(value) && value.toExponential().replace(/e.*|\D/g, "").length > 12);
  if (Math.abs(total) <= extent(computed.map(Math.abs)).max / 1000 && Math.abs(total) <= bound(rest)) return true;
  // The offset of a subtotal carries the errors of all its values, also of those that cancel. A value about as small as
  // the total is no such offset: the errors of values that cancel can match it by chance, so they do not count for it.
  return computed.some((offset) => {
    const parts = Math.abs(total) <= Math.abs(offset) / 1000 ? values : rest;
    const at = parts.indexOf(offset);
    return parts.reduce((so, value, index) => (index === at ? so : so + value), 0) === -offset;
  });
}

/**
 * The sum of `values` as written in decimals, so 0.1 + 0.2 - 0.3 is 0. A sum too large for a number is a whole bigint.
 * A value a report computed, such as -(0.1 + 0.2), carries a rounding error in its last digits; a sum that is no more
 * than such errors is 0 too. Equal and opposite values leave no error, so what stands beside them is kept.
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
  if (value !== 0 && isResidue(value, values)) return 0;
  return Number.isFinite(value) ? value : total / 10n ** BigInt(-power);
}

/** The estimated width of chart text, on the wide side: 6 units for most characters at size 10, more for wide ones. */
export function textWidth(text: string, size = 10): number {
  let width = 0;
  for (const char of text) {
    if (char.codePointAt(0)! >= 0x1100) width += 12; // Such as CJK and emoji.
    else width += /[MW@%]/.test(char) ? 10 : /[A-Zmw]/.test(char) ? 8 : 6;
  }
  return (width * size) / 10;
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
  const at = (value: number) => place(value, min, max) * 100;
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

/**
 * A stacked chart's columns: positive parts stack up from zero, negative parts down, and the total is signed. When a
 * column adds up to more than a number holds, every height is scaled down alike; values and totals stay as they are.
 */
export function stackColumns(chart: ChartOf<"stacked">) {
  const stack = (scale: number) => {
    const columns = chart.categories.map((category, index) => {
      let up = 0;
      let down = 0;
      const parts = chart.series.map((series, si) => {
        const value = series.values[index]!;
        const height = value / scale;
        const start = value >= 0 ? up : down;
        if (value >= 0) up += height;
        else down += height;
        return { si, label: series.label, value, from: start, to: start + height };
      });
      return { category, total: sum(parts.map((part) => part.value)), up, down, parts };
    });
    return { columns, ...extent(columns.flatMap((column) => [column.up, column.down])) };
  };
  const plain = stack(1);
  return Number.isFinite(plain.min) && Number.isFinite(plain.max) ? plain : stack(2 * chart.series.length);
}

/** Each stacked column's width: an even share of the drawing, or more when its category or total needs it. */
export function columnWidths(columns: readonly { category: string; total: number | bigint }[]): number[] {
  const even = Math.max(320, columns.length * 56) / columns.length;
  return columns.map(({ category, total }) => Math.max(even, textWidth(category) + 4, textWidth(fmt(total), 11) + 4));
}

/** The value range a line chart draws: from zero (or the lowest value) to a rounded-up top. */
export function lineRange(chart: ChartOf<"line">): { min: number; max: number } {
  const { min, max: top } = extent(chart.series.flatMap((s) => s.values));
  const max = top === min ? min + 1 : top > 5 ? Math.min(Number.MAX_VALUE, Math.ceil(top / 5) * 5) : top;
  return { min, max };
}

/** The space left of a line chart's drawing area, so the longest of its axis numbers, up to 31 characters, shows in full. */
export function lineLeft(ticks: readonly number[]): number {
  const longest = Math.max(...ticks.map((value) => fmt(value).length));
  return longest <= 5 ? 34 : Math.min(200, 10 + 6 * longest);
}

/** How a line chart's x label sits on its point; the end labels align inward, so a long one stays inside the drawing. */
export const labelAnchor = (index: number, count: number): "start" | "middle" | "end" =>
  count < 2 ? "middle" : index === 0 ? "start" : index === count - 1 ? "end" : "middle";

const LABEL_GAP = 6;
/** The drawing width a line chart needs so its first and last x labels fit side by side, 560 or more. */
export function lineWidth(labels: readonly string[], sides: number): number {
  const ends = labels.length < 2 ? textWidth(labels[0] ?? "") : textWidth(labels[0]!) + LABEL_GAP + textWidth(labels.at(-1)!);
  return Math.max(560, sides + ends);
}

/** The x labels that fit beside each other, by index: always the first and the last, and each other one with room. */
export function lineLabels(labels: readonly string[], x: (index: number) => number): number[] {
  const last = labels.length - 1;
  if (last < 1) return labels.map((_, index) => index);
  const limit = x(last) - textWidth(labels[last]!) - LABEL_GAP;
  const shown = [0];
  let end = x(0) + textWidth(labels[0]!);
  for (let index = 1; index < last; index += 1) {
    const half = textWidth(labels[index]!) / 2;
    if (x(index) - half < end + LABEL_GAP || x(index) + half > limit) continue;
    shown.push(index);
    end = x(index) + half;
  }
  return [...shown, last];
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
