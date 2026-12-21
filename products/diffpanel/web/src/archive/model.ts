import type { ArchivedBy, ReviewSummary, StoredReview } from "../lib/api";
import { normalizeFilter } from "../lib/sidebar";
import { standaloneReport } from "../reports/standalone/model";

export type ArchivedKind = "review" | "report" | "bundle" | "chapters";
export type KindFilter = ArchivedKind | "all";
export type ByFilter = ArchivedBy | "all";

export const KIND_FILTERS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "review", label: "Reviews" },
  { id: "report", label: "Reports" },
  { id: "bundle", label: "Report sets" },
  { id: "chapters", label: "Chapter reviews" },
];
export const BY_FILTERS: { id: ByFilter; label: string }[] = [
  { id: "all", label: "Anyone" },
  { id: "owner", label: "You" },
  { id: "auto", label: "Auto" },
];
export const KIND_LABEL: Record<ArchivedKind, string> = { review: "Review", report: "Report", bundle: "Report set", chapters: "Chapter review" };

/** One row of the Archive page. */
export interface ArchivedRow {
  reviewId: string;
  title: string;
  kind: ArchivedKind;
  /** When it was done: submitted when it asks for decisions, all read otherwise; null when not known (yet). */
  doneAt: string | null;
  archivedAt: string;
  by: ArchivedBy;
  series?: { id: string; title: string };
}

/** A series with at least one listed run, and how many of its runs are archived. */
export interface SeriesCard {
  id: string;
  title: string;
  archived: number;
}

const isArchived = (summary: ReviewSummary): summary is ReviewSummary & { archivedAt: string } => typeof summary.archivedAt === "string";

/** An archived review's detail tells a review, a report and a report set apart. */
export const needsDetail = isArchived;

/**
 * A request with a bundle, or reports and no decision items, is a report set; a lone report is a report. Until the
 * detail loads, a review with no decision items counts as a report.
 */
function kindOf(summary: ReviewSummary, detail: StoredReview | undefined): ArchivedKind {
  if (!detail) return summary.decisionItems === 0 ? "report" : "review";
  if (detail.request.bundle) return "bundle";
  if (standaloneReport(detail.request)) return "report";
  return summary.decisionItems === 0 ? "bundle" : "review";
}

/** A report or set is done when every report in it has been read; it is done at the last read. */
function readAt(detail: StoredReview | undefined): string | null {
  if (!detail) return null;
  const reports = detail.request.items.filter((item) => item.type === "report");
  const receipts = new Map((detail.decisions.reports ?? []).map((receipt) => [receipt.itemId, receipt.readAt]));
  const times = reports.map((report) => receipts.get(report.id));
  if (!times.length || times.some((at) => !at)) return null;
  return (times as string[]).reduce((last, at) => (Date.parse(at) > Date.parse(last) ? at : last));
}

/** The archived reviews of a listing that includes archived ones, newest archived first. */
export function archivedRows(summaries: readonly ReviewSummary[], details: ReadonlyMap<string, StoredReview> = new Map()): ArchivedRow[] {
  return summaries.filter(isArchived).map((summary): ArchivedRow => {
    const detail = details.get(summary.reviewId);
    return {
      reviewId: summary.reviewId,
      title: summary.title,
      kind: kindOf(summary, detail),
      // A review with decisions is done when submitted; one with only reports, when they are all read.
      doneAt: summary.decisionItems === 0 ? readAt(detail) : summary.submittedAt,
      archivedAt: summary.archivedAt,
      by: summary.archivedBy ?? "owner",
      ...(summary.series ? { series: summary.series } : {}),
    };
  }).sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt) || a.title.localeCompare(b.title));
}

/** The rows the search and both filters keep. The search matches the title and the series title. */
export function filterRows(rows: readonly ArchivedRow[], { query = "", kind = "all", by = "all" }: { query?: string; kind?: KindFilter; by?: ByFilter }): ArchivedRow[] {
  const needle = normalizeFilter(query);
  return rows.filter((row) => (kind === "all" || row.kind === kind) && (by === "all" || row.by === by) &&
    (!needle || normalizeFilter(`${row.title}\n${row.series?.title ?? ""}`).includes(needle)));
}

/** Every series the listing names, with its archived run count, by title. */
export function seriesCards(summaries: readonly ReviewSummary[]): SeriesCard[] {
  const cards = new Map<string, SeriesCard>();
  for (const summary of summaries) {
    if (!summary.series) continue;
    const card = cards.get(summary.series.id) ?? { id: summary.series.id, title: summary.series.title, archived: 0 };
    if (isArchived(summary)) card.archived += 1;
    cards.set(card.id, card);
  }
  return [...cards.values()].sort((a, b) => a.title.localeCompare(b.title));
}

/** What the auto-archive rule does; undefined when the host did not say. */
export function autoArchiveLine(days: number | null | undefined): string {
  if (days === undefined) return "Done items can archive on their own after a set number of days. Nothing is deleted.";
  if (days === null) return "Nothing archives on its own. Nothing is deleted.";
  return `Submitted reviews and read reports archive ${days} days after they are done. Open reviews and unread reports stay. Nothing is deleted.`;
}

/** What the banner on an archived screen says. */
export function bannerLine(archivedAt: string, by: ArchivedBy, autoArchiveDays?: number | null): string {
  const how = by === "auto"
    ? typeof autoArchiveDays === "number" ? ` automatically, ${autoArchiveDays} days after it was done` : " automatically"
    : " by you";
  return `Archived ${dayMonth(archivedAt)}${how}. It stays readable and exportable, and agents can still read its decisions.`;
}

export const dayMonth = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
