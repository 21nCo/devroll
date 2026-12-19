import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  inlineReportLinks,
  isDecisionItem,
  validateReviewRequest,
  type ReportBlock,
  type ReportLink,
  type ReviewRequest,
  type ReviewReportItem,
} from "../index.js";

const exampleUrl = new URL("../../../examples/reports/monday-bundle.json", import.meta.url);
const raw = readFileSync(exampleUrl, "utf8");

function load(): ReviewRequest {
  const result = validateReviewRequest(JSON.parse(raw));
  expect(result.errors).toEqual([]);
  if (!result.valid) throw new Error("The Monday bundle example does not validate");
  return result.request;
}

/** Each block of a report with the sections it sits in, outermost first. */
function blocksOf(blocks: ReportBlock[], sections: Extract<ReportBlock, { type: "section" }>[] = []):
  { block: ReportBlock; sections: Extract<ReportBlock, { type: "section" }>[] }[] {
  return blocks.flatMap((block) => {
    const inner = block.type === "section" ? [...sections, block] : sections;
    const nested = block.type === "section" || block.type === "columns" ? blocksOf(block.blocks, inner) : [];
    return [{ block, sections }, ...nested];
  });
}

/** Structured and inline links in one block. */
function linksOf(block: ReportBlock): ReportLink[] {
  const links: (ReportLink | undefined)[] = [];
  switch (block.type) {
    case "text": links.push(...inlineReportLinks(block.text)); break;
    case "stats": links.push(...block.items.map((item) => item.link)); break;
    case "list":
    case "checklist":
      block.items.forEach((item) => links.push(item.link, ...inlineReportLinks(item.text)));
      break;
    case "table": links.push(...block.rows.map((row) => row.link)); break;
    case "chart":
      if (block.kind === "bar") links.push(...block.series.map((entry) => entry.link));
      else if (block.kind === "timeline") links.push(...block.rows.map((row) => row.link));
      else if (block.kind === "graph") links.push(...block.nodes.map((node) => node.link));
      break;
  }
  return links.filter((link): link is ReportLink => link !== undefined);
}

describe("the Monday bundle example", () => {
  const request = load();
  const reports = request.items.filter((item): item is ReviewReportItem => item.type === "report");
  const reportById = new Map(reports.map((item) => [item.id, item]));
  const decisions = request.items.filter(isDecisionItem);

  it("validates as a diffpanel.review/1 bundle entered at a main report without a parent", () => {
    expect(request.bundle).toBeDefined();
    const main = reportById.get(request.bundle!.main);
    expect(main).toBeDefined();
    expect(main!.report.parent).toBeUndefined();
  });

  it("links the main report to at least three sub-reports by card and by summary link", () => {
    const main = reportById.get(request.bundle!.main)!;
    const children = new Set(reports.filter((item) => item.report.parent === main.id).map((item) => item.id));
    const blocks = blocksOf(main.report.blocks).map(({ block }) => block);
    const carded = new Set(blocks.flatMap((block) => block.type === "report" ? [block.to] : []));
    const summary = blocks.find((block) => block.type === "text" && block.id === "summary");
    expect(summary).toBeDefined();
    const summaryTargets = new Set(linksOf(summary!).flatMap((link) => link.to === undefined ? [] : [link.to]));

    const both = [...children].filter((id) => carded.has(id) && summaryTargets.has(id));
    expect(both.length).toBeGreaterThanOrEqual(3);
  });

  it("nests a sub-report two parent levels under the main report", () => {
    const depth = (item: ReviewReportItem): number =>
      item.report.parent === undefined ? 0 : 1 + depth(reportById.get(item.report.parent)!);
    const carded = reports.filter((item) => depth(item) === 2).filter((item) => {
      const child = reportById.get(item.report.parent!)!;
      return child.report.parent === request.bundle!.main &&
        blocksOf(child.report.blocks).some(({ block }) => block.type === "report" && block.to === item.id);
    });
    expect(carded.length).toBeGreaterThanOrEqual(1);
  });

  it("raises every decision item (three) from a report, with a decision block in the report that raised it", () => {
    // The main report's stats and decide section promise three.
    expect(decisions.length).toBe(3);
    for (const item of decisions) {
      expect(item.fromReport, item.id).toBeTypeOf("string");
      const source = reportById.get(item.fromReport!);
      expect(source, item.id).toBeDefined();
      const placed = blocksOf(source!.report.blocks).some(({ block }) => block.type === "decision" && block.item === item.id);
      expect(placed, item.id).toBe(true);
    }
  });

  it("gives every attention line an id", () => {
    const attention = reports.flatMap((item) => blocksOf(item.report.blocks))
      .flatMap(({ block }) => block.type === "list" && block.style === "attention" ? [block] : []);
    const lines = attention.flatMap((list) => list.items);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const line of lines) expect(line.id, line.text).toBeTypeOf("string");
  });

  it("has a table whose rows link to other reports", () => {
    const linked = reports.flatMap((owner) => blocksOf(owner.report.blocks)
      .flatMap(({ block }) => block.type === "table" ? [block] : [])
      .filter((table) => table.rows.length > 0 && table.rows.every((row) =>
        row.link?.to !== undefined && row.link.to !== owner.id && reportById.has(row.link.to))));
    expect(linked.length).toBeGreaterThanOrEqual(1);
  });

  it("deep links into a folded section of another report", () => {
    /** The anchor ids a report holds inside a collapsed section. */
    const foldedAnchors = (item: ReviewReportItem): Set<string> => new Set(
      blocksOf(item.report.blocks)
        .filter(({ sections }) => sections.some((section) => section.collapsed === true))
        .flatMap(({ block }) => [
          ..."id" in block && block.id !== undefined ? [block.id] : [],
          ...block.type === "table" ? block.rows.flatMap((row) => row.id === undefined ? [] : [row.id]) : [],
          ...block.type === "list" ? block.items.flatMap((line) => line.id === undefined ? [] : [line.id]) : [],
        ]),
    );
    const deepLinks = reports.flatMap((item) => [
      ...item.report.glance?.link ? [item.report.glance.link] : [],
      ...blocksOf(item.report.blocks).flatMap(({ block }) => linksOf(block)),
    ]
      .filter((link) => link.to !== undefined && link.to !== item.id && link.at !== undefined)
      .filter((link) => {
        const target = reportById.get(link.to!);
        return target !== undefined && foldedAnchors(target).has(link.at!);
      }));
    expect(deepLinks.length).toBeGreaterThanOrEqual(1);
  });

  it("holds only synthetic data", () => {
    // Scan decoded string values, so JSON escapes cannot hide a URL or key.
    const strings: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (typeof value === "object" && value !== null) Object.entries(value).forEach(([key, entry]) => {
        strings.push(key);
        collect(entry);
      });
    };
    collect(JSON.parse(raw));
    const decoded = strings.join("\n");
    const urls = decoded.match(/https?:\/\/[^\s"()]+/gi) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(new URL(url).hostname, url).toBe("example.test");
    expect(decoded).not.toMatch(/\b[A-Z][A-Z0-9]+-\d+\b/);
  });
});
