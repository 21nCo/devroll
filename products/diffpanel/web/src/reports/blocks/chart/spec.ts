import type { ChartPattern, ChartSpec } from "chartfn/echarts";
import type { ReportLink } from "diffpanel";
import type { Tone } from "../../model";
import { colour, extent, fmt, hasData, NO_POINTS, palettePlaces, repeats, stackTotals, sum, textWidth, withUnit, type DrawnChart, type Mark } from "./model";
import { FONT_SIZE, type ChartColours } from "./theme";

// Turns a chart block into ChartFn's format, the same way for the page and for the finished pictures of an export.

export { isDrawnChart, type DrawnChart } from "./model";

export const MAX_SIZE = 4096;
export const BAR_OVERFLOW_REASON = "Too many bars to draw here. These are the values.";

/** Whether an axis can hold all of these values, zero and its fixed end, with room for the rounding of its ends. */
function fitsAxis(values: readonly number[], end = 0): boolean {
  const { min, max } = extent(values);
  return Number.isFinite((Math.max(max, end) - min) * 10);
}

/** Whether a chart with data is drawn. If not, its values are shown as a list. */
export function canDraw(block: DrawnChart): boolean {
  switch (block.kind) {
    case "bar": return fitsAxis(block.series.flatMap((bar) => (bar.prev === undefined ? [bar.value] : [bar.value, bar.prev])), block.max);
    case "line":
    case "area":
    case "combined": return fitsAxis(block.series.flatMap((series) => series.values), block.max);
    case "stacked": {
      const reach = (sign: 1 | -1) => block.categories.map((_, index) => block.series.reduce((so, { values }) => so + sign * Math.max(0, sign * values[index]!), 0));
      return fitsAxis([...reach(1), ...reach(-1)], block.max);
    }
    case "pie":
    case "donut": return fitsAxis([block.series.reduce((so, slice) => so + slice.value, 0)]);
    case "scatter": {
      const points = block.series.flatMap((series) => series.points);
      return fitsAxis(points.map((point) => point.x)) && fitsAxis(points.map((point) => point.y));
    }
  }
}

/** The height of drawings for which ChartFn does not calculate a fitted height. */
export const defaultChartHeight = (narrow = false): number => narrow ? 220 : 260;

/** The narrowest and the widest a stacked chart makes a column for its label and total. */
const COLUMN = { least: 56, most: 200 };
/**
 * The least width in pixels a chart needs, or 0 when it fits any: a stacked chart's columns must hold their label and
 * total. With only some series `shown` a total can be longer than that of all, so both count.
 */
export function chartWidth(block: DrawnChart, shown?: readonly number[], wrapLabels = false): number {
  if (block.kind !== "stacked") return 0;
  const totals = [block, ...(shown ? [only(block, shown)] : [])].flatMap(stackTotals);
  const widest = (texts: readonly string[]) => texts.reduce((most, text) => Math.max(most, textWidth(text, FONT_SIZE)), 0);
  // ChartFn can wrap category names. Totals always need a single line.
  const labels = widest(block.categories) / (wrapLabels ? 2 : 1);
  const values = widest(totals.map((total) => withUnit(total, block.unit)));
  let needed = Math.max(COLUMN.least, Math.max(labels, values) + 8);
  if (wrapLabels) {
    const words = block.categories.map((label) => Math.ceil(widest(label.split(/\s+/))));
    const pairWidth = (widths: number[]) => widths.reduce((most, width, index) =>
      Math.max(most, (width + (widths[index + 1] ?? 0)) / 2), 0);
    needed = Math.max(needed, pairWidth(words) + 8);
    // A short name that already fits may stay on one line next to a longer word.
    const lines = block.categories.map((label, index) => {
      const full = Math.ceil(textWidth(label, FONT_SIZE));
      return full <= needed - 4 ? full : words[index]!;
    });
    needed = Math.max(needed, pairWidth(lines) + 2);
  }
  const column = Math.min(COLUMN.most, needed);
  const numbers = widest([...block.series.flatMap((series) => series.values), ...totals].map(fmt));
  // Beside the columns stand the numbers of the axis, its name and the margins.
  return Math.min(MAX_SIZE, Math.ceil(block.categories.length * column + numbers + (block.unit ? 30 : 0) + 40));
}

/** Whether the chart in the page can be zoomed: only when it has many points. */
export function zooms(block: DrawnChart): boolean {
  switch (block.kind) {
    case "line":
    case "area":
    case "combined": return block.x.length > 40;
    case "stacked": return block.categories.length > 40;
    case "scatter": return block.series.some((series) => series.points.length > 200);
    default: return false;
  }
}

const PATTERNS = ["solid", "dashed", "dotted", "dash-dot"] as const satisfies ChartPattern[];
/** What tells each series or slice from an earlier one of the same colour. */
const patternsOf = (series: DrawnChart["series"]): ChartPattern[] => repeats(series).map((repeat) => PATTERNS[repeat % PATTERNS.length]!);

export interface LegendEntry {
  label: string;
  /** As a style. */
  colour: string;
  pattern: ChartPattern;
  mark: "line" | "fill" | "area" | "point";
  /** What stands behind the name: the sum of a stacked series, the value of a slice, or that a series has no points. */
  sum?: string;
}

/** The legend's entries in the order of the block's series or slices. A bar chart names its bars itself. */
export function legendOf(block: DrawnChart): LegendEntry[] {
  if (block.kind === "bar") return [];
  const patterns = patternsOf(block.series);
  const places = palettePlaces(block.series);
  const entries = (mark: LegendEntry["mark"], sums?: readonly (string | undefined)[]): LegendEntry[] => block.series.map(({ label, tone }, index) => ({
    label, colour: colour(tone, places[index]!), pattern: patterns[index]!, mark, ...(sums?.[index] === undefined ? {} : { sum: sums[index] }),
  }));
  switch (block.kind) {
    case "line":
    case "area": return entries(block.kind);
    case "combined": return entries("fill").map((entry, index) => {
      const { as } = block.series[index]!;
      return as === "bar" ? entry : { ...entry, mark: as };
    });
    case "stacked": return entries("fill", block.series.map((series) => withUnit(sum(series.values), block.unit)));
    case "pie":
    case "donut": return entries("fill", block.series.map((slice) => withUnit(slice.value, block.unit)));
    case "scatter": return entries("point", block.series.map((series) => (series.points.length === 0 ? NO_POINTS : undefined)));
  }
}

/** The block with only some of its series or slices. */
const only = <B extends DrawnChart>(block: B, shown: readonly number[]): B => ({ ...block, series: shown.map((index) => block.series[index]!) });

/** Whether the chart still has something to draw with only these series or slices. */
export const showsData = (block: DrawnChart, shown: readonly number[]): boolean => hasData(only(block, shown));

export const isRound = (block: DrawnChart) => block.kind === "pie" || block.kind === "donut";
/** The mark in the block for one in a drawing that shows only some series or slices. */
export const toBlock = (block: DrawnChart, shown: readonly number[], { seriesIndex, dataIndex }: Mark): Mark =>
  isRound(block) ? { seriesIndex, dataIndex: shown[dataIndex] ?? -1 } : { seriesIndex: shown[seriesIndex] ?? -1, dataIndex };
/** The other way round; undefined while the mark is hidden. */
export function toDrawing(block: DrawnChart, shown: readonly number[], { seriesIndex, dataIndex }: Mark): Mark | undefined {
  const at = shown.indexOf(isRound(block) ? dataIndex : seriesIndex);
  if (at < 0) return undefined;
  return isRound(block) ? { seriesIndex, dataIndex: at } : { seriesIndex: at, dataIndex };
}

/** The value axis with its name and its fixed end, if any. With a fixed end it starts at zero unless a value lies below. */
function valueAxis(max: number | undefined, values: readonly number[], label?: string) {
  if (max === undefined && !label) return {};
  return { axes: { y: { ...(label ? { label } : {}), ...(max === undefined ? {} : { ...(extent(values).min < 0 ? {} : { min: 0 }), max }) } } };
}

/**
 * The chart in ChartFn's format. `page` adds what only a page can do: a tooltip, and zoom where there are many points.
 * `shown` lists the series or slices to draw by their place in the block, whose colours and patterns they keep.
 */
export function chartSpec(block: DrawnChart, { theme, tones }: ChartColours, page: boolean, shown: readonly number[] = block.series.map((_, index) => index)): ChartSpec {
  const places = palettePlaces(block.series);
  const colourAt = (tone: Tone | undefined, index: number) => (tone ? tones[tone] : theme.palette[index]!);
  const options = { legend: { show: false }, tooltip: page, theme, ...(page && zooms(block) ? { zoom: true } : {}) };
  const patterns = patternsOf(block.series);
  const seriesOf = (series: readonly { label: string; values: number[]; tone?: Tone | undefined }[], unit: string | undefined) =>
    shown.map((index) => {
      const { label, values, tone } = series[index]!;
      return { name: label, values: [...values], texts: values.map((value) => withUnit(value, unit)), color: colourAt(tone, places[index]!), pattern: patterns[index]! };
    });

  switch (block.kind) {
    case "bar":
      return {
        type: "bar",
        data: {
          dimensions: block.series.map((bar) => bar.label),
          series: [{
            values: block.series.map((bar) => bar.value),
            previous: block.series.map((bar) => bar.prev ?? null),
            texts: block.series.map((bar) => `${withUnit(bar.value, block.unit)}${bar.prev === undefined ? "" : ` · was ${fmt(bar.prev)}`}`),
            colors: block.series.map((bar) => colourAt(bar.tone, 0)),
          }],
        },
        options: { orientation: "horizontal", valueLabels: true, ...options, ...valueAxis(block.max, block.series.flatMap((bar) => [bar.value, bar.prev ?? 0])) },
      };
    case "line":
    case "area":
      return {
        type: block.kind,
        data: { dimensions: [...block.x], series: seriesOf(block.series, block.unit) },
        options: { ...options, ...valueAxis(block.max, block.series.flatMap((series) => series.values), block.unit) },
      };
    case "combined":
      return {
        type: "combo",
        data: { dimensions: [...block.x], series: seriesOf(block.series, block.unit).map((series, at) => ({ ...series, type: block.series[shown[at]!]!.as })) },
        options: { ...options, ...valueAxis(block.max, block.series.flatMap((series) => series.values), block.unit) },
      };
    case "stacked":
      return {
        type: "bar",
        data: {
          dimensions: [...block.categories],
          totals: stackTotals(only(block, shown)).map((total) => withUnit(total, block.unit)),
          series: seriesOf(block.series, block.unit),
        },
        options: { stacked: true, ...options, ...valueAxis(block.max, block.series.flatMap((series) => series.values), block.unit) },
      };
    case "pie":
    case "donut": {
      const slices = shown.map((index) => block.series[index]!);
      return {
        type: block.kind,
        data: {
          dimensions: slices.map((slice) => slice.label),
          series: [{
            values: slices.map((slice) => slice.value),
            texts: slices.map((slice) => withUnit(slice.value, block.unit)),
            colors: shown.map((index) => colourAt(block.series[index]!.tone, places[index]!)),
            patterns: shown.map((index) => patterns[index]!),
          }],
        },
        options: { valueLabels: true, ...options },
      };
    }
    case "scatter":
      return {
        type: "scatter",
        data: {
          series: shown.map((index) => {
            const { label, tone, points } = block.series[index]!;
            const texts = points.map(({ x, y }) => `${fmt(x)}, ${fmt(y)}`);
            return {
              name: label,
              x: points.map((point) => point.x),
              values: points.map((point) => point.y),
              labels: points.map((point, at) => point.label ?? texts[at]!),
              texts,
              color: colourAt(tone, places[index]!),
              pattern: patterns[index]!,
            };
          }),
        },
        options: {
          ...options,
          axes: {
            x: { type: "linear", ...(block.xLabel === undefined ? {} : { label: block.xLabel }) },
            ...(block.yLabel === undefined ? {} : { y: { label: block.yLabel } }),
          },
        },
      };
  }
}

/** The link of the mark at a place in the block. */
export function linkAt(block: DrawnChart, seriesIndex: number, dataIndex: number): ReportLink | undefined {
  switch (block.kind) {
    case "bar":
    case "pie":
    case "donut": return block.series[dataIndex]?.link;
    case "scatter": return block.series[seriesIndex]?.points[dataIndex]?.link;
    default: return undefined;
  }
}
