import {
  inlineReportLinks, isDecisionItem,
  type ReportBlock, type ReportLink, type ReviewDecisionItem, type ReviewDecisions, type ReviewReportItem, type ReviewRequest,
} from "diffpanel";
import { isReportItem } from "../reports/model";

// What an HTML export holds, and the names of its two files. Plain functions, so the page component only renders.

export interface ExportInput {
  /** The review as stored. Not changed. */
  request: ReviewRequest;
  /** The decisions and report receipts at export time. */
  decisions: ReviewDecisions;
  /** When the export was made, as an ISO timestamp. */
  exportedAt: string;
  /** Export this report alone; leave it out for the whole review, every report and decision. */
  reportId?: string;
}

export interface ExportScope {
  /** Set when the file holds one report. */
  reportId?: string;
  reports: ReviewReportItem[];
  decisions: ReviewDecisionItem[];
  /** Whether the file holds an item, so a link to it can stay inside the file. */
  includes: (itemId: string) => boolean;
}

export function exportScope({ request, reportId }: Pick<ExportInput, "request" | "reportId">): ExportScope {
  if (reportId === undefined) {
    const ids = new Set(request.items.map((item) => item.id));
    return { reports: request.items.filter(isReportItem), decisions: request.items.filter(isDecisionItem), includes: (id) => ids.has(id) };
  }
  const item = request.items.find((entry) => entry.id === reportId);
  if (!item || !isReportItem(item)) throw new Error(`Cannot export report "${reportId}": the review has no such report.`);
  return { reportId, reports: [item], decisions: [], includes: (id) => id === reportId };
}

function* links(blocks: readonly ReportBlock[]): Generator<ReportLink> {
  const found = (...entries: (ReportLink | undefined)[]) => entries.filter((link): link is ReportLink => link !== undefined);
  for (const block of blocks) {
    switch (block.type) {
      case "text": yield* inlineReportLinks(block.text); break;
      case "stats": yield* found(...block.items.map((item) => item.link)); break;
      case "list":
      case "checklist":
        for (const line of block.items) yield* found(line.link, ...inlineReportLinks(line.text));
        break;
      case "table": yield* found(...block.rows.map((row) => row.link)); break;
      case "chart":
        if (block.kind === "bar") yield* found(...block.series.map((entry) => entry.link));
        else if (block.kind === "timeline") yield* found(...block.rows.map((row) => row.link));
        else if (block.kind === "graph") yield* found(...block.nodes.map((node) => node.link));
        break;
      case "report": yield { to: block.to }; break;
      case "section":
      case "columns": yield* links(block.blocks); break;
    }
  }
}

/** The items a report links to that the file does not hold, in the order the report first links to them. */
export function linkedElsewhere(item: ReviewReportItem, scope: ExportScope): string[] {
  const ids = new Set<string>();
  for (const link of [...(item.report.glance?.link ? [item.report.glance.link] : []), ...links(item.report.blocks)]) {
    if (link.url === undefined && link.to !== undefined && !scope.includes(link.to)) ids.add(link.to);
  }
  return [...ids];
}

export interface ExportFiles {
  html: string;
  json: string;
}

/** `<review>.html` and `<review>.json`, or `<review>-<report>` for one report; characters a file name should not hold become "-". */
export function exportFiles({ request, reportId }: Pick<ExportInput, "request" | "reportId">): ExportFiles {
  const clean = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, 80);
  const stem = clean(reportId === undefined ? request.reviewId : `${request.reviewId}-${reportId}`) || "review";
  return { html: `${stem}.html`, json: `${stem}.json` };
}

/** The source file: the request, the decisions and the report receipts (`decisions.reports`) at export time. */
export function exportJson({ request, decisions, exportedAt, reportId }: ExportInput): string {
  const scope = reportId === undefined ? { kind: "review" } : { kind: "report", itemId: reportId };
  return `${JSON.stringify({ schema: "diffpanel.export/1", exportedAt, scope, request, decisions }, null, 2)}\n`;
}

/** "20 Dec 2026, 09:21 UTC": the same wording wherever the file is made or opened. */
export function formatExportedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} UTC`;
}
