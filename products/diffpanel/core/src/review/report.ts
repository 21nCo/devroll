import { z } from "zod";
import { evidenceSchema, httpUrl, text, timestamp } from "./fields.js";

// Report items in `diffpanel.review/1`: read-only items built from a closed set of generic blocks. Browser-safe.

/** Sections and columns nest at most this deep inside one report. */
export const MAX_REPORT_NESTING = 4;

const tone = z.enum(["danger", "warn", "info", "ok", "neutral"]);
const runStatus = z.enum(["success", "partial", "failed", "held"]);
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Expected a time as HH:MM");
const blockId = text.optional();

type Path = (string | number)[];
type Issue = (path: Path, message: string) => void;

/**
 * A link inside Diffpanel or out of it. `to` is an item id in the same review, `at` an anchor inside that report
 * (a section id, table row id or list line id) and `url` an http or https URL.
 */
export const reportLinkSchema = z.strictObject({
  to: text.optional(),
  at: text.optional(),
  url: httpUrl.optional(),
}).superRefine((link, ctx) => {
  if (link.url !== undefined && (link.to !== undefined || link.at !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["url"], message: "A link has either to or url, not both" });
  } else if (link.url === undefined && link.to === undefined) {
    ctx.addIssue({ code: "custom", path: [link.at === undefined ? "to" : "at"], message: "A link needs to or url" });
  }
});

/** The two link shapes reportLinkSchema accepts, for JSON Schema output, which has no form for its refinement. */
export const reportLinkShapes = z.union([
  z.strictObject({ to: text, at: text.optional() }),
  z.strictObject({ url: httpUrl }),
]);

const statSchema = z.strictObject({
  label: text,
  value: text,
  delta: z.strictObject({ text, dir: z.enum(["up", "down", "flat"]), good: z.boolean().optional() }).optional(),
  note: text.optional(),
  tone: tone.optional(),
  link: reportLinkSchema.optional(),
});

const listItemSchema = z.strictObject({
  id: text.optional(),
  text,
  dir: z.enum(["up", "down", "flat", "new"]).optional(),
  good: z.boolean().optional(),
  tone: tone.optional(),
  link: reportLinkSchema.optional(),
});

const chartBase = { type: z.literal("chart"), id: blockId, title: text, note: text.optional() };
const seriesValues = z.strictObject({ label: text, values: z.array(z.number()), tone: tone.optional() });
const unit = text.optional();
/** The fixed end of a value axis. No value may lie above it, so a drawing never cuts one off. */
const max = z.number().positive("Expected a number above 0").optional();
/** The parts of a whole, for pie and donut. */
const slices = z.array(z.strictObject({
  label: text, value: z.number().min(0, "Expected 0 or more"), tone: tone.optional(), link: reportLinkSchema.optional(),
}));

function checkSeriesLength(axis: string, length: number, series: { values: number[] }[], ctx: z.RefinementCtx): void {
  series.forEach(({ values }, index) => {
    if (values.length !== length) {
      ctx.addIssue({ code: "custom", path: ["series", index, "values"], message: `Expected one value per entry of ${axis}` });
    }
  });
}

const ABOVE_MAX = "Value is above max";

function checkSeriesMax(chart: { max?: number; series: { values: number[] }[] }, ctx: z.RefinementCtx): void {
  const { max: end, series } = chart;
  if (end === undefined) return;
  series.forEach(({ values }, index) => values.forEach((value, at) => {
    if (value > end) ctx.addIssue({ code: "custom", path: ["series", index, "values", at], message: ABOVE_MAX });
  }));
}

/**
 * A stacked column reaches as high as its positive parts together. The part that takes a column past max is reported.
 * It reads each value once, so series that do not match the categories cost no more than their own values.
 */
function checkStackMax(chart: { max?: number; series: { values: number[] }[] }, ctx: z.RefinementCtx): void {
  const { max: end, series } = chart;
  if (end === undefined) return;
  const passes = (sum: number): boolean => sum - end > end * (8 * Number.EPSILON);
  const sums: number[] = [];
  const remainders: number[] = [];
  series.forEach(({ values }, index) => values.forEach((value, at) => {
    const before = sums[at] ?? 0;
    const path = ["series", index, "values", at];
    if (value > end) ctx.addIssue({ code: "custom", path, message: ABOVE_MAX });
    if (passes(before)) return;
    // Compensate for rounding across many parts, so the range needs only floating-point precision as slack.
    const part = Math.max(value, 0) - (remainders[at] ?? 0);
    const sum = before + part;
    sums[at] = sum;
    remainders[at] = (sum - before) - part;
    if (value <= end && passes(sum)) {
      ctx.addIssue({ code: "custom", path, message: "The positive values of this category add up to more than max" });
    }
  }));
}

const chartSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...chartBase,
    kind: z.literal("bar"),
    unit,
    max,
    series: z.array(z.strictObject({
      label: text, value: z.number(), prev: z.number().optional(), tone: tone.optional(), link: reportLinkSchema.optional(),
    })),
  }).superRefine((chart, ctx) => {
    const { max: end, series } = chart;
    if (end === undefined) return;
    series.forEach((bar, index) => {
      for (const field of ["value", "prev"] as const) {
        const value = bar[field];
        if (value !== undefined && value > end) ctx.addIssue({ code: "custom", path: ["series", index, field], message: ABOVE_MAX });
      }
    });
  }),
  z.strictObject({ ...chartBase, kind: z.literal("line"), unit, max, x: z.array(text), series: z.array(seriesValues) })
    .superRefine((chart, ctx) => {
      checkSeriesLength("x", chart.x.length, chart.series, ctx);
      checkSeriesMax(chart, ctx);
    }),
  z.strictObject({ ...chartBase, kind: z.literal("stacked"), unit, max, categories: z.array(text), series: z.array(seriesValues) })
    .superRefine((chart, ctx) => {
      checkSeriesLength("categories", chart.categories.length, chart.series, ctx);
      checkStackMax(chart, ctx);
    }),
  z.strictObject({ ...chartBase, kind: z.literal("area"), unit, max, x: z.array(text), series: z.array(seriesValues) })
    .superRefine((chart, ctx) => {
      checkSeriesLength("x", chart.x.length, chart.series, ctx);
      checkSeriesMax(chart, ctx);
    }),
  z.strictObject({ ...chartBase, kind: z.literal("pie"), unit, series: slices }),
  z.strictObject({ ...chartBase, kind: z.literal("donut"), unit, series: slices }),
  z.strictObject({
    ...chartBase,
    kind: z.literal("scatter"),
    xLabel: text.optional(),
    yLabel: text.optional(),
    series: z.array(z.strictObject({
      label: text,
      tone: tone.optional(),
      points: z.array(z.strictObject({ x: z.number(), y: z.number(), label: text.optional(), link: reportLinkSchema.optional() })),
    })),
  }),
  /** Bars, lines and areas over the same x labels and one value axis. */
  z.strictObject({
    ...chartBase,
    kind: z.literal("combined"),
    unit,
    max,
    x: z.array(text),
    series: z.array(seriesValues.extend({ as: z.enum(["bar", "line", "area"]) })),
  }).superRefine((chart, ctx) => {
    checkSeriesLength("x", chart.x.length, chart.series, ctx);
    checkSeriesMax(chart, ctx);
  }),
  z.strictObject({
    ...chartBase,
    kind: z.literal("timeline"),
    day: text.optional(),
    from: clock,
    to: clock,
    rows: z.array(z.strictObject({ label: text, time: clock, status: runStatus, link: reportLinkSchema.optional() })),
  }),
  z.strictObject({
    ...chartBase,
    kind: z.literal("graph"),
    nodes: z.array(z.strictObject({
      id: text, label: text, sub: text.optional(), tone: tone.optional(), link: reportLinkSchema.optional(),
    })),
    edges: z.array(z.strictObject({ from: text, to: text })),
  }).superRefine((chart, ctx) => {
    const nodeIds = new Set<string>();
    chart.nodes.forEach(({ id }, index) => {
      if (nodeIds.has(id)) ctx.addIssue({ code: "custom", path: ["nodes", index, "id"], message: "Duplicate node id in this chart" });
      nodeIds.add(id);
    });
    chart.edges.forEach((edge, index) => {
      for (const end of ["from", "to"] as const) {
        if (!nodeIds.has(edge[end])) {
          ctx.addIssue({ code: "custom", path: ["edges", index, end], message: "Unknown node id in this chart" });
        }
      }
    });
  }),
]);

const tableSchema = z.strictObject({
  type: z.literal("table"),
  id: blockId,
  title: text,
  columns: z.array(z.strictObject({
    label: text, align: z.literal("right").optional(), sort: z.enum(["text", "number"]).optional(),
  })).min(1),
  rows: z.array(z.strictObject({
    id: text.optional(),
    cells: z.array(z.string()),
    sort: z.array(z.number().nullable()).optional(),
    tone: tone.optional(),
    link: reportLinkSchema.optional(),
  })),
  filter: z.boolean().optional(),
  note: text.optional(),
}).superRefine((table, ctx) => {
  table.rows.forEach((row, index) => {
    if (row.cells.length !== table.columns.length) {
      ctx.addIssue({ code: "custom", path: ["rows", index, "cells"], message: "Expected one cell per column" });
    }
    if (row.sort && row.sort.length !== table.columns.length) {
      ctx.addIssue({ code: "custom", path: ["rows", index, "sort"], message: "Expected one sort key per column" });
    }
  });
});

const leafBlocks = [
  z.strictObject({ type: z.literal("text"), id: blockId, text }),
  z.strictObject({ type: z.literal("stats"), id: blockId, items: z.array(statSchema).min(1) }),
  z.strictObject({
    type: z.literal("list"),
    id: blockId,
    title: text.optional(),
    style: z.enum(["bullets", "changes", "attention"]),
    items: z.array(listItemSchema),
    empty: text.optional(),
  }),
  chartSchema,
  tableSchema,
  z.strictObject({
    type: z.literal("checklist"),
    id: blockId,
    title: text,
    items: z.array(z.strictObject({ text, done: z.boolean(), note: text.optional(), link: reportLinkSchema.optional() })),
  }),
  /** A card for another report item in the same review. */
  z.strictObject({ type: z.literal("report"), to: text, note: text.optional() }),
  /** A decision item of the same review, decided in place. */
  z.strictObject({ type: z.literal("decision"), item: text }),
  evidenceSchema,
] as const;

const sectionSchema = z.strictObject({
  type: z.literal("section"),
  id: text,
  title: text,
  collapsed: z.boolean().optional(),
  note: text.optional(),
  get blocks(): z.ZodArray<typeof reportBlockSchema> {
    return z.array(reportBlockSchema);
  },
});

const columnsSchema = z.strictObject({
  type: z.literal("columns"),
  id: blockId,
  get blocks(): z.ZodArray<typeof reportBlockSchema> {
    return z.array(reportBlockSchema);
  },
});

/** The closed set of report blocks: report content plus the five evidence types. */
export const reportBlockSchema: z.ZodDiscriminatedUnion<
  [...typeof leafBlocks, typeof sectionSchema, typeof columnsSchema], "type"
> = z.discriminatedUnion("type", [...leafBlocks, sectionSchema, columnsSchema]);

/** Every block type a report may hold. */
export const REPORT_BLOCK_TYPES = [
  "text", "stats", "list", "chart", "table", "checklist", "section", "columns", "report", "decision",
  "code", "diff", "link", "diagram", "issues",
] as const;

const seriesSchema = z.strictObject({ id: text, title: text });

export const reportSchema = z.strictObject({
  /** What produced it: a routine, a tool or an agent. */
  source: text,
  icon: text.optional(),
  run: z.strictObject({ at: timestamp, status: runStatus, note: text.optional(), previous: timestamp.optional() }).optional(),
  /** The report item this one sits under. */
  parent: text.optional(),
  /** The number shown on the report's card; defaults to its first stat. */
  glance: statSchema.optional(),
  /** The series this report is an instance of, such as the daily status or the weekly Pulse. */
  series: seriesSchema.optional(),
  /** Which day of the series this instance belongs to, as YYYY-MM-DD. Only a report in a series has one. */
  instanceDate: z.iso.date().optional(),
  blocks: z.array(reportBlockSchema),
}).superRefine((report, ctx) => {
  if (report.instanceDate !== undefined && report.series === undefined) {
    ctx.addIssue({ code: "custom", path: ["instanceDate"], message: "An instance date needs a series" });
  }
});

/** A review whose reports form one set, entered at `main`. */
export const bundleSchema = z.strictObject({ title: text, main: text, period: text.optional() });

const absent = (message: string) => z.never({ error: message }).optional();

export const reportItemSchema = z.strictObject({
  id: text,
  type: z.literal("report"),
  title: text,
  summary: text,
  group: text.optional(),
  report: reportSchema,
  actions: absent("Report items have no actions"),
  recommended: absent("Report items have no recommendation"),
  recommendationReason: absent("Report items have no recommendation"),
  comment: absent("Report items have no comment rules"),
});

export type ReportBlock = z.infer<typeof reportBlockSchema>;
export type ReportLink = z.infer<typeof reportLinkSchema>;
export type Report = z.infer<typeof reportSchema>;
export type ReviewBundle = z.infer<typeof bundleSchema>;
export type ReviewReportItem = z.infer<typeof reportItemSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The path of the first section or columns block nested deeper than MAX_REPORT_NESTING in a decoded request, or
 * null. It walks without recursion so it can run before parsing an untrusted request.
 */
export function findTooDeepReportBlock(input: unknown): Path | null {
  if (!isRecord(input) || !Array.isArray(input.items)) return null;
  for (const [itemIndex, item] of input.items.entries()) {
    if (!isRecord(item) || !isRecord(item.report) || !Array.isArray(item.report.blocks)) continue;
    const stack: { blocks: unknown[]; index: number; path: Path }[] = [
      { blocks: item.report.blocks, index: 0, path: ["items", itemIndex, "report", "blocks"] },
    ];
    while (stack.length) {
      const frame = stack.at(-1)!;
      if (frame.index === frame.blocks.length) {
        stack.pop();
        continue;
      }
      const index = frame.index++;
      const block = frame.blocks[index];
      if (!isRecord(block) || (block.type !== "section" && block.type !== "columns") || !Array.isArray(block.blocks)) continue;
      if (stack.length > MAX_REPORT_NESTING) return [...frame.path, index];
      stack.push({ blocks: block.blocks, index: 0, path: [...frame.path, index, "blocks"] });
    }
  }
  return null;
}

interface CheckedItem {
  id: string;
  type?: "decision" | "report";
  fromReport?: string;
  report?: Report;
}

/** Calls `visit` on every block of a report, sections and columns included, with its path. */
function walkBlocks(blocks: ReportBlock[], path: Path, visit: (block: ReportBlock, path: Path) => void): void {
  blocks.forEach((block, index) => {
    const blockPath = [...path, index];
    visit(block, blockPath);
    if (block.type === "section" || block.type === "columns") walkBlocks(block.blocks, [...blockPath, "blocks"], visit);
  });
}

/** Anchor ids in a report: block, section, list line and table row ids. Reports duplicates. */
function collectAnchors(report: Report, path: Path, issue: Issue): Set<string> {
  const anchors = new Set<string>();
  const add = (id: string | undefined, idPath: Path): void => {
    if (id === undefined) return;
    if (anchors.has(id)) issue(idPath, "Duplicate anchor id in this report");
    anchors.add(id);
  };
  walkBlocks(report.blocks, [...path, "blocks"], (block, blockPath) => {
    if ("id" in block) add(block.id, [...blockPath, "id"]);
    if (block.type === "list") block.items.forEach((line, index) => add(line.id, [...blockPath, "items", index, "id"]));
    if (block.type === "table") block.rows.forEach((row, index) => add(row.id, [...blockPath, "rows", index, "id"]));
  });
  return anchors;
}

interface BlockLink {
  link: ReportLink;
  path: Path;
  /** Written inside text, where the path names the whole text. */
  inline: boolean;
}

/** Each link and inline text link in a report block, a list line's own link before those in its text, with the path to check it at. */
function blockLinks(block: ReportBlock, path: Path): BlockLink[] {
  const links: BlockLink[] = [];
  const add = (link: ReportLink | undefined, linkPath: Path): void => {
    if (link) links.push({ link, path: linkPath, inline: false });
  };
  const addText = (value: string, textPath: Path): void => {
    for (const link of inlineReportLinks(value)) links.push({ link, path: textPath, inline: true });
  };
  const each = <T extends { link?: ReportLink }>(entries: T[], ...keys: Path): void => {
    entries.forEach((entry, index) => add(entry.link, [...path, ...keys, index, "link"]));
  };
  switch (block.type) {
    case "text": addText(block.text, [...path, "text"]); break;
    case "stats": each(block.items, "items"); break;
    case "list":
    case "checklist":
      block.items.forEach((line, index) => {
        add(line.link, [...path, "items", index, "link"]);
        addText(line.text, [...path, "items", index, "text"]);
      });
      break;
    case "table": each(block.rows, "rows"); break;
    case "chart":
      if (block.kind === "bar" || block.kind === "pie" || block.kind === "donut") each(block.series, "series");
      else if (block.kind === "scatter") block.series.forEach(({ points }, index) => each(points, "series", index, "points"));
      else if (block.kind === "timeline") each(block.rows, "rows");
      else if (block.kind === "graph") each(block.nodes, "nodes");
      break;
  }
  return links;
}

/**
 * Every link of a report, block by block: its glance link, then its blocks' links and inline text links, with a report
 * card or decision block as a link to its item. A list line's own link comes before those in its text.
 */
export function reportLinks(report: Report): ReportLink[] {
  const links: ReportLink[] = report.glance?.link ? [report.glance.link] : [];
  walkBlocks(report.blocks, [], (block, path) => {
    for (const { link } of blockLinks(block, path)) links.push(link);
    if (block.type === "report") links.push({ to: block.to });
    if (block.type === "decision") links.push({ to: block.item });
  });
  return links;
}

/**
 * The index of the closing `)` for a target, or the whitespace or end of text that left it unclosed.
 */
function inlineTargetEnd(value: string, open: number): number {
  let depth = 0;
  for (let index = open + 1; index < value.length; index += 1) {
    const char = value[index]!;
    if (/\s/.test(char)) return index;
    if (char === "(") depth += 1;
    else if (char === ")") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return value.length;
}

/** Index the balanced targets inside a failed target so each nested candidate can look up its end. */
function nestedTargetEnds(value: string, start: number, end: number): Map<number, number> {
  const closing: number[] = [];
  const targets = new Map<number, number>();
  for (let index = end - 1; index >= start; index -= 1) {
    if (value[index] === ")") closing.push(index);
    else if (value[index] === "(") {
      const close = closing.pop();
      if (close !== undefined && value[index - 1] === "]") targets.set(index, close);
    }
  }
  return targets;
}

/** A run of report text: plain, or the label of an inline link. */
export interface ReportTextSegment {
  text: string;
  link?: ReportLink;
}

function inlineLink(target: string): ReportLink | undefined {
  if (target.startsWith("r:")) {
    const hash = target.indexOf("#");
    const to = target.slice(2, hash === -1 ? undefined : hash);
    return hash === -1 ? { to } : { to, at: target.slice(hash + 1) };
  }
  return /^https?:\/\//i.test(target) ? { url: target } : undefined;
}

/**
 * Report text split into plain runs and inline links: `[label](r:<item>)`, `[label](r:<item>#<anchor>)` or
 * `[label](https://…)`. A label holds no square brackets. When a target is unclosed, index the balanced
 * parentheses in that span once and look for inner links without scanning their targets again.
 */
export function inlineReportSegments(value: string): ReportTextSegment[] {
  const segments: ReportTextSegment[] = [];
  let plain = 0;
  let failedTargetEnd = 0;
  let nestedEnds: Map<number, number> | undefined;
  const push = (text: string, link?: ReportLink): void => {
    if (!text) return;
    const last = segments.at(-1);
    if (!link && last && !last.link) last.text += text;
    else segments.push(link ? { text, link } : { text });
  };
  let index = value.indexOf("[");
  while (index !== -1) {
    let close = index + 1;
    while (close < value.length && value[close] !== "]" && value[close] !== "[") close += 1;
    if (value[close] !== "]" || close === index + 1 || value[close + 1] !== "(") {
      index = value.indexOf("[", value[close] === "[" ? close : close + 1);
      continue;
    }
    const open = close + 1;
    const end = open < failedTargetEnd ? nestedEnds?.get(open) ?? failedTargetEnd : inlineTargetEnd(value, open);
    if (value[end] !== ")") {
      if (open >= failedTargetEnd) {
        nestedEnds = nestedTargetEnds(value, open + 1, end);
        failedTargetEnd = end;
      }
      index = value.indexOf("[", open + 1);
      continue;
    }
    const link = inlineLink(value.slice(open + 1, end));
    if (link) {
      push(value.slice(plain, index));
      push(value.slice(index + 1, close), link);
      plain = end + 1;
    }
    index = value.indexOf("[", end + 1);
  }
  push(value.slice(plain));
  return segments;
}

/** The inline links in report text, as inlineReportSegments reads them. */
export function inlineReportLinks(value: string): ReportLink[] {
  return inlineReportSegments(value).flatMap((segment) => (segment.link ? [segment.link] : []));
}

/** Cross-references of report items: parents, bundle, report and decision blocks, links and anchors. */
export function checkReportReferences(
  items: readonly CheckedItem[],
  bundle: ReviewBundle | undefined,
  issue: Issue,
): void {
  const byId = new Map(items.map((item) => [item.id, item]));
  const reportOf = (id: string): Report | undefined => byId.get(id)?.report;
  const anchors = new Map<string, Set<string>>();
  items.forEach((item, index) => {
    if (item.report) anchors.set(item.id, collectAnchors(item.report, ["items", index, "report"], issue));
  });

  if (bundle && !reportOf(bundle.main)) issue(["bundle", "main"], "Bundle main must name a report item");

  // One instance per series and day inside a review, as the library keeps one per series and day.
  const instances = new Set<string>();
  items.forEach(({ report }, index) => {
    if (!report?.series || report.instanceDate === undefined) return;
    const key = JSON.stringify([report.series.id, report.instanceDate]);
    if (instances.has(key)) {
      issue(["items", index, "report", "instanceDate"], `Series ${report.series.id} already has an instance on ${report.instanceDate} in this review`);
    }
    instances.add(key);
  });

  items.forEach((item, index) => {
    const path: Path = ["items", index];
    if (item.fromReport !== undefined && !reportOf(item.fromReport)) {
      issue([...path, "fromReport"], "fromReport must name a report item");
    }
    const report = item.report;
    if (!report) return;
    const reportPath = [...path, "report"];

    // Follow the parent chain to a report without a parent.
    if (report.parent !== undefined) {
      const seen = new Set([item.id]);
      let current: string | undefined = report.parent;
      let root = item.id;
      while (current !== undefined) {
        if (!reportOf(current)) {
          issue([...reportPath, "parent"], current === report.parent ? "Parent must name a report item" : "Parent chain names an item that is not a report");
          root = "";
          break;
        }
        if (seen.has(current)) {
          issue([...reportPath, "parent"], "Parent chain has a cycle");
          root = "";
          break;
        }
        seen.add(current);
        root = current;
        current = reportOf(current)!.parent;
      }
      if (bundle && root && reportOf(bundle.main) && root !== bundle.main) {
        issue([...reportPath, "parent"], "Report is not reachable from bundle.main");
      }
    } else if (bundle && reportOf(bundle.main) && item.id !== bundle.main) {
      issue(reportPath, "Report is not reachable from bundle.main: it needs a parent");
    }

    const checkLink = (link: ReportLink, linkPath: Path, inline: boolean): void => {
      if (link.url !== undefined) {
        if (inline && !httpUrl.safeParse(link.url).success) issue(linkPath, `Invalid link URL ${link.url}`);
        return;
      }
      const target = link.to ?? "";
      if (!byId.has(target)) {
        issue(inline ? linkPath : [...linkPath, "to"], inline ? `Unknown link target r:${target}` : "Unknown link target");
        return;
      }
      if (link.at === undefined) return;
      if (!anchors.get(target)?.has(link.at)) {
        issue(inline ? linkPath : [...linkPath, "at"], inline
          ? `Unknown anchor r:${target}#${link.at}`
          : "Unknown anchor in the linked report");
      }
    };

    if (report.glance?.link) checkLink(report.glance.link, [...reportPath, "glance", "link"], false);
    walkBlocks(report.blocks, [...reportPath, "blocks"], (block, blockPath) => {
      for (const { link, path: linkPath, inline } of blockLinks(block, blockPath)) checkLink(link, linkPath, inline);
      if (block.type === "report" && !reportOf(block.to)) {
        issue([...blockPath, "to"], byId.has(block.to) ? "A report card must name a report item, not a decision item" : "Unknown report item");
      }
      if (block.type === "decision") {
        const target = byId.get(block.item);
        if (!target) issue([...blockPath, "item"], "Unknown decision item");
        else if (target.report) issue([...blockPath, "item"], "A decision block must name a decision item, not a report item");
      }
    });
  });
}
