import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { reportLinks, reviewRequestJsonSchema, validateReviewRequest, type Report, type ReportBlock } from "../index.js";

// An invented weekly report that shows every chart kind, for people and agents to copy from.
const raw = readFileSync(new URL("../../../examples/reports/chart-kinds.json", import.meta.url), "utf8");

type ChartBlock = Extract<ReportBlock, { type: "chart" }>;

function chartsIn(blocks: ReportBlock[]): ChartBlock[] {
  return blocks.flatMap((block) => {
    if (block.type === "chart") return [block];
    return block.type === "section" || block.type === "columns" ? chartsIn(block.blocks) : [];
  });
}

function parseReports(): Report[] {
  const result = validateReviewRequest(JSON.parse(raw));
  if (!result.valid) throw new Error(result.errors.join("\n"));
  return result.request.items.flatMap((item) => (item.type === "report" ? [item.report] : []));
}

/** The chart kinds the exported schema knows, so a kind added to the format is missed here until the example has it. */
function schemaChartKinds(): string[] {
  const kinds = new Set<string>();
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const { properties } = node as { properties?: { type?: { const?: unknown }; kind?: { const?: unknown } } };
    if (properties?.type?.const === "chart" && typeof properties.kind?.const === "string") kinds.add(properties.kind.const);
    Object.values(node).forEach(visit);
  };
  visit(reviewRequestJsonSchema());
  return [...kinds].sort();
}

describe("chart kinds example report", () => {
  it("is a valid diffpanel.review/1 request", () => {
    expect(validateReviewRequest(JSON.parse(raw)).errors).toEqual([]);
  });

  it("shows every chart kind of the format with values", () => {
    const charts = parseReports().flatMap(({ blocks }) => chartsIn(blocks));
    const filled = charts.filter((chart) => !("series" in chart) || chart.series.length > 0);
    expect([...new Set(filled.map(({ kind }) => kind))].sort()).toEqual(schemaChartKinds());
    expect(schemaChartKinds()).toEqual(expect.arrayContaining(["area", "bar", "combined", "donut", "graph", "line", "pie", "scatter", "stacked", "timeline"]));
  });

  it("covers a fixed end, previous values, a long series, a long label and an empty chart", () => {
    const charts = parseReports().flatMap(({ blocks }) => chartsIn(blocks));
    expect(charts.some((chart) => "max" in chart && chart.max === 100 && chart.unit === "%")).toBe(true);
    expect(charts.some((chart) => chart.kind === "bar" && chart.series.some(({ prev }) => prev !== undefined))).toBe(true);
    expect(charts.some((chart) => "x" in chart && chart.x.length > 40)).toBe(true);
    expect(charts.some((chart) => "series" in chart && chart.series.some(({ label }) => label.length > 80))).toBe(true);
    expect(charts.some((chart) => "series" in chart && chart.series.length === 0)).toBe(true);
    const as = charts.flatMap((chart) => (chart.kind === "combined" ? chart.series.map((series) => series.as) : []));
    expect(new Set(as)).toEqual(new Set(["bar", "line", "area"]));
  });

  it("links from bars, slices and points in each allowed form", () => {
    for (const kind of ["bar", "pie", "donut", "scatter"]) {
      const charts = parseReports().flatMap((report) => chartsIn(report.blocks).filter((chart) => chart.kind === kind).map((chart) => ({ ...report, glance: undefined, blocks: [chart] })));
      expect(charts.flatMap(reportLinks), kind).not.toEqual([]);
    }
    const links = parseReports().flatMap(({ blocks }) => chartsIn(blocks)).flatMap((chart) => reportLinks({ source: "Example", blocks: [chart] }));
    expect(links.some(({ to, at }) => to !== undefined && at === undefined)).toBe(true);
    expect(links.some(({ to, at }) => to !== undefined && at !== undefined)).toBe(true);
    expect(links.some(({ url }) => url !== undefined)).toBe(true);
  });

  it("names only example.com addresses", () => {
    const hosts = [...raw.matchAll(/\bhttps?:\/\/([^/"?#)\s]+)/g)].map((match) => match[1]);
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set(["example.com"]));
    expect(raw).not.toContain("@");
  });
});
