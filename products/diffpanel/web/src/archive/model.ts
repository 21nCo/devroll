import { isDecisionItem } from "diffpanel";
import type { ArchivedBy, ReviewSummary, StoredReview } from "../lib/api";
import { formatDay } from "../lib/review";
import { normalizeFilter } from "../lib/sidebar";
import { standaloneReport } from "../reports/standalone/model";

const DAY_MS = 86_400_000;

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
  /** True while the detail lookup that determines the final kind is pending or failed. */
  unresolved?: boolean;
  /** True once a matching detail says which decisions and reports the item holds; until then doneAt is provisional. */
  detailed: boolean;
  /** When it was done: submitted for decisions, last read for reports, or the later of both for mixed items; null until complete.
   *  Without a detail it is the submission alone, so show it only when `detailed`. */
  doneAt: string | null;
  archivedAt: string;
  by: ArchivedBy;
  series?: { id: string; title: string };
  /** Every indexed series this review belongs to (primary and secondary), used for search. */
  allSeries?: { id: string; title: string }[];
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
  const hasReport = detail.request.items.some((item) => item.type === "report");
  return summary.decisionItems === 0 && hasReport ? "bundle" : "review";
}

function latestTimestamp(timestamps: readonly string[]): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const at of timestamps) {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return null;
    if (latest === null || ms > latestMs) {
      latest = at;
      latestMs = ms;
    }
  }
  return latest;
}

/**
 * When an item was done: submitted when it asks for decisions, all reports read when it holds reports, or the later
 * of the two for mixed items. Returns null while either required part is incomplete; never uses restore time.
 */
function doneAt(summary: ReviewSummary, detail: StoredReview | undefined): string | null {
  const submittedAt = summary.state === "submitted" ? summary.submittedAt : null;
  if (!detail) return summary.decisionItems === 0 ? null : submittedAt;
  const decides = detail.request.items.some(isDecisionItem);
  const reports = detail.request.items.filter((item) => item.type === "report");
  if (!decides && !reports.length) return null;
  const timestamps: string[] = [];
  if (decides) {
    if (!submittedAt) return null;
    timestamps.push(submittedAt);
  }
  if (reports.length) {
    const receipts = new Map((detail.decisions.reports ?? []).map((receipt) => [receipt.itemId, receipt.readAt]));
    for (const report of reports) {
      const at = receipts.get(report.id);
      if (!at) return null;
      timestamps.push(at);
    }
  }
  return latestTimestamp(timestamps);
}

/** The archived reviews of a listing that includes archived ones, newest archived first. */
export function archivedRows(
  summaries: readonly ReviewSummary[],
  details: ReadonlyMap<string, StoredReview> = new Map(),
  unresolvedIds: ReadonlySet<string> = new Set(),
): ArchivedRow[] {
  return summaries.filter(isArchived).map((summary): ArchivedRow => {
    const raw = details.get(summary.reviewId);
    const detail = raw?.request.revision === summary.revision ? raw : undefined;
    const allSeries = reviewSeries(summary, detail);
    const unresolved = !detail && unresolvedIds.has(summary.reviewId);
    return {
      reviewId: summary.reviewId,
      title: summary.title,
      kind: kindOf(summary, detail),
      ...(unresolved ? { unresolved: true } : {}),
      detailed: detail !== undefined,
      doneAt: doneAt(summary, detail),
      archivedAt: summary.archivedAt,
      by: summary.archivedBy ?? "owner",
      ...(summary.series ? { series: summary.series } : {}),
      ...(allSeries.length ? { allSeries } : {}),
    };
  }).sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt) || a.title.localeCompare(b.title));
}

/** The rows the search and both filters keep. The search matches the title and every series title. */
export function filterRows(rows: readonly ArchivedRow[], { query = "", kind = "all", by = "all" }: { query?: string; kind?: KindFilter; by?: ByFilter }): ArchivedRow[] {
  const needle = normalizeFilter(query);
  return rows.filter((row) => {
    if (kind !== "all" && (row.unresolved || row.kind !== kind)) return false;
    if (by !== "all" && row.by !== by) return false;
    if (!needle) return true;
    const seriesText = row.allSeries ? row.allSeries.map((entry) => entry.title).join("\n") : (row.series?.title ?? "");
    return normalizeFilter(`${row.title}\n${seriesText}`).includes(needle);
  });
}

/** Every indexed series a review belongs to, deduplicated so each review counts once per series. */
function reviewSeries(summary: ReviewSummary, detail: StoredReview | undefined): { id: string; title: string }[] {
  const found = new Map<string, { id: string; title: string }>();
  if (summary.series) found.set(summary.series.id, summary.series);
  if (detail?.request.revision === summary.revision) {
    for (const item of detail.request.items) {
      if (item.type !== "report") continue;
      const report = item.report;
      if (report?.series && report.instanceDate !== undefined && !found.has(report.series.id)) {
        found.set(report.series.id, report.series);
      }
    }
  }
  return [...found.values()];
}

/** Every series the listing names, with its archived run count, by title. */
export function seriesCards(summaries: readonly ReviewSummary[], details: ReadonlyMap<string, StoredReview> = new Map()): SeriesCard[] {
  const cards = new Map<string, SeriesCard>();
  for (const summary of summaries) {
    for (const series of reviewSeries(summary, details.get(summary.reviewId))) {
      const card = cards.get(series.id) ?? { id: series.id, title: series.title, archived: 0 };
      if (isArchived(summary)) card.archived += 1;
      cards.set(card.id, card);
    }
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
export function bannerLine(archivedAt: string, by: ArchivedBy, doneAt?: string | null): string {
  let how = " by you";
  if (by === "auto") {
    const archivedMs = Date.parse(archivedAt);
    const doneMs = doneAt ? Date.parse(doneAt) : Number.NaN;
    const days = Number.isFinite(archivedMs) && Number.isFinite(doneMs) && archivedMs >= doneMs
      ? Math.floor((archivedMs - doneMs) / DAY_MS)
      : null;
    if (days !== null && days >= 1) {
      const unit = days === 1 ? "day" : "days";
      how = ` automatically, ${days} ${unit} after it was done`;
    } else {
      how = " automatically";
    }
  }
  return `Archived ${formatDay(archivedAt)}${how}. It stays readable and exportable, and agents can still read its decisions.`;
}
