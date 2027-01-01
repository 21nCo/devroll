import {
  isDecisionItem, reportLinks,
  type ReportBlock, type ReviewDecisionItem, type ReviewDecisions, type ReviewReportItem, type ReviewRequest,
} from "diffpanel";
import { isReportItem } from "../reports/model";
import { actionLabel } from "../review/model";
import type { InlineScreenshots } from "./screenshots/model";

export const MAX_EXPORT_WIDTH = 1100;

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
  /** Name the files after the revision too (`<review>-r<revision>`), so exports of two revisions sit side by side. */
  revisioned?: boolean;
  /** The images of the screenshots the file shows, from `inlineScreenshots`. Without them, each image shows as missing. */
  screenshots?: InlineScreenshots;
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

/** The items (reports and decisions) a report links to that the file does not hold, in the order the report first links to them. */
export function linkedElsewhere(item: ReviewReportItem, scope: ExportScope): string[] {
  const ids = new Set<string>();
  for (const link of reportLinks(item.report)) {
    if (link.url === undefined && link.to !== undefined && !scope.includes(link.to)) ids.add(link.to);
  }
  return [...ids];
}

/** The most bytes of images that stay inside the page: 25 MB. An export with more is a bundle. */
export const IMAGE_BUDGET = 25_000_000;

/** The form an export has, and what decided it. */
export interface ExportForm {
  /** One HTML file, or a ZIP file with `review.html` and `assets/`. */
  form: "file" | "bundle";
  /** How many screenshots the export holds. One that several views show counts once; a missing one does not count. */
  screenshots: number;
  /** The size of its images: the screenshots and the marks of what changed, as exported. */
  imageBytes: number;
}

export interface ExportFiles {
  /** The page or, for a bundle, the ZIP file that holds it. */
  html: string;
  json: string;
}

/**
 * A name part that is safe in a file name. One that had to change, holds a capital (a case-insensitive file system
 * would read "Weekly" and "weekly" as one file) or, for the review part, holds "-r<digits>" (which would read as
 * the revision) ends with a hash of the original, so two IDs never share a file.
 */
function namePart(text: string, max: number, fallback: string, review = false): string {
  const clean = text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, max).replace(/-+$/, "");
  if (clean === text && !/[A-Z]/.test(text) && !(review && /-r\d/.test(text))) return clean;
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return `${clean || fallback}~${hash.toString(16).padStart(8, "0")}`;
}

/** The exact prefix shared by every revisioned export of a review. */
export function exportReviewPrefix(reviewId: string): string {
  return `${namePart(reviewId, 48, "review", true) || "review"}-r`;
}

/**
 * `<review>.html` and `<review>.json`, or `<review>-<report>` for one report; characters a file name should not hold
 * become "-". Revisioned names are `<review>-r<revision>` and `<review>-r<revision>-<report>`.
 */
export function exportFiles({ request, reportId, revisioned }: Pick<ExportInput, "request" | "reportId" | "revisioned">): ExportFiles {
  if (revisioned) {
    const report = reportId === undefined ? "" : "-" + namePart(reportId, 40, "report");
    const stem = `${exportReviewPrefix(request.reviewId)}${request.revision}${report}`;
    return { html: `${stem}.html`, json: `${stem}.json` };
  }
  const clean = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, 80);
  const stem = clean(reportId === undefined ? request.reviewId : `${request.reviewId}-${reportId}`) || "review";
  return { html: `${stem}.html`, json: `${stem}.json` };
}

/** The names of a bundle: the ZIP file takes the place of the page. */
export const bundleFiles = ({ html, json }: ExportFiles): ExportFiles => ({ html: html.replace(/\.html$/, ".zip"), json });

function* shownDecisions(blocks: readonly ReportBlock[]): Generator<string> {
  for (const block of blocks) {
    if (block.type === "decision") yield block.item;
    else if (block.type === "section" || block.type === "columns") yield* shownDecisions(block.blocks);
  }
}

/**
 * What a report's page can show of a decision: its evidence and proposal are not on the page. The recommendation is
 * there for a decided one too, as the app's page shows it beside the choice made.
 */
function shownItem(item: ReviewDecisionItem) {
  const { id, title, summary, recommended, recommendationReason } = item;
  return { id, title, summary, recommended, recommendedLabel: actionLabel(item, recommended), recommendationReason };
}

/**
 * The source file. A whole review's holds the request, the decisions and the report receipts (`decisions.reports`) at
 * export time. One report's holds only that report (`item`), its receipt, the decisions its blocks show (their
 * records, and under `decisions.items` what the page shows of each) and the review's header, so sharing it shares
 * nothing else; the items it links to are named under `scope.linked`.
 * It is not a review request, which could not stand without the items its links name.
 */
export function exportJson({ request, decisions, exportedAt, reportId }: ExportInput): string {
  const write = (body: object) => `${JSON.stringify({ schema: "diffpanel.export/1", exportedAt, ...body }, null, 2)}\n`;
  if (reportId === undefined) return write({ scope: { kind: "review" }, request, decisions });
  const item = request.items.find((entry) => entry.id === reportId) as ReviewReportItem;
  const linked = linkedElsewhere(item, exportScope({ request, reportId })).map((id) => ({ id, title: request.items.find((entry) => entry.id === id)?.title ?? id }));
  const shown = new Set(shownDecisions(item.report.blocks));
  const { reviewId, revision, title, ask, requestedBy, createdAt } = request;
  return write({
    scope: { kind: "report", itemId: reportId, linked },
    review: { reviewId, revision, title, ask, requestedBy, createdAt },
    item,
    receipt: (decisions.reports ?? []).find((receipt) => receipt.itemId === reportId) ?? null,
    decisions: {
      items: request.items.filter(isDecisionItem).filter((entry) => shown.has(entry.id)).map(shownItem),
      decided: decisions.decisions.filter((entry) => shown.has(entry.itemId)),
      open: decisions.open.filter((id) => shown.has(id)),
      stale: decisions.stale.filter((id) => shown.has(id)),
    },
  });
}

/** "20 Dec 2026, 09:21 UTC": the same wording wherever the file is made or opened. */
export function formatExportedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} UTC`;
}
