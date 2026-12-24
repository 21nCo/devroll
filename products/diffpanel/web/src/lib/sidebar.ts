import { isReportSummary } from "../reports/standalone/model.js";
import type { ReviewSummary } from "./api.js";

export interface MonthFold {
  /** YYYY-MM in local time. */
  key: string;
  label: string;
  reviews: ReviewSummary[];
}

/** One entry of the Reports section: a report on its own, or a series shown as its latest instance. */
export interface ReportEntry {
  /** The review the entry opens: the report itself, or the series' latest instance. */
  review: ReviewSummary;
  /** What the row and rail call the entry: the review's title, or the series title. */
  title: string;
  /** The editions of the series the library lists, or 0 for a report with no series. */
  editions: number;
  /** Every review the entry stands for, so the row is current while an earlier edition is open. */
  reviewIds: string[];
}

export interface SidebarGroups {
  /** Open reviews, newest first. */
  open: ReviewSummary[];
  /** Reviews with no decision items, standalone reports and report bundles, newest first. One entry per series. */
  reports: ReportEntry[];
  /** Submitted reviews from the current month, most recently submitted first. */
  submitted: ReviewSummary[];
  /** Older submitted reviews, one fold per month, newest month first. */
  older: MonthFold[];
}

const time = (iso: string | null) => (iso ? Date.parse(iso) : Number.NaN);
const submittedTime = (review: ReviewSummary) => {
  const at = time(review.submittedAt);
  return Number.isNaN(at) ? time(review.createdAt) : at;
};
const newestFirst = (a: number, b: number) => (Number.isNaN(b) ? -1 : Number.isNaN(a) ? 1 : b - a);
const monthKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;

export function normalizeFilter(text: string): string {
  // The locale-independent lowercase of İ is i followed by a combining dot.
  return text.trim().toLowerCase().replaceAll("i\u0307", "i");
}

export function matchesFilter(review: ReviewSummary, filter: string): boolean {
  const query = normalizeFilter(filter);
  return !query || normalizeFilter(`${review.title}\n${review.reviewId}`).includes(query);
}

/** The latest instance of a series is the one dated last; a review with no date sorts before every dated one. */
const instanceOrder = (a: ReviewSummary, b: ReviewSummary) =>
  (b.instanceDate ?? "").localeCompare(a.instanceDate ?? "") || newestFirst(time(a.createdAt), time(b.createdAt));

/**
 * Reports as sidebar entries: a report in a series is one entry for the whole series, opening its latest instance, and
 * a report with no series is its own. A filter keeps an entry when any of its reports, or the series title, matches.
 */
function reportEntries(reports: readonly ReviewSummary[], filter: string): ReportEntry[] {
  const bySeries = new Map<string, ReviewSummary[]>();
  const entries: { entry: ReportEntry; members: ReviewSummary[] }[] = [];
  for (const review of reports) {
    const members = review.series ? bySeries.get(review.series.id) : undefined;
    if (members) {
      members.push(review);
      continue;
    }
    const group = [review];
    if (review.series) bySeries.set(review.series.id, group);
    entries.push({ entry: { review, title: review.title, editions: 0, reviewIds: [] }, members: group });
  }
  const query = normalizeFilter(filter);
  return entries.flatMap(({ entry, members }) => {
    const [latest] = members.sort(instanceOrder);
    if (latest?.series) entry.title = latest.series.title;
    const title = latest?.series ? normalizeFilter(latest.series.title) : "";
    if (query && !title.includes(query) && !members.some((review) => matchesFilter(review, filter))) return [];
    return [{ ...entry, review: latest!, editions: latest?.series ? members.length : 0, reviewIds: members.map((review) => review.reviewId) }];
  });
}

/** An archived review leaves the working lists; the Archive page lists it. */
export const isArchived = (review: ReviewSummary): review is ReviewSummary & { archivedAt: string } => typeof review.archivedAt === "string";

export function groupReviews(listed: readonly ReviewSummary[], filter = "", now = new Date()): SidebarGroups {
  const reviews = listed.filter((review) => !isArchived(review));
  const matching = reviews.filter((review) => matchesFilter(review, filter));
  const reports = reportEntries(reviews.filter(isReportSummary), filter)
    .sort((a, b) => newestFirst(time(a.review.createdAt), time(b.review.createdAt)));
  const shown = matching.filter((review) => !isReportSummary(review));
  const open = shown.filter((review) => review.state === "open")
    .sort((a, b) => newestFirst(time(a.createdAt), time(b.createdAt)));
  const submitted = shown.filter((review) => review.state === "submitted")
    .sort((a, b) => newestFirst(submittedTime(a), submittedTime(b)));
  const current = monthKey(now);
  const recent: ReviewSummary[] = [];
  const folds = new Map<string, MonthFold>();
  for (const review of submitted) {
    const at = submittedTime(review);
    const date = new Date(Number.isNaN(at) ? now.getTime() : at);
    const key = monthKey(date);
    if (key >= current) {
      recent.push(review);
      continue;
    }
    let fold = folds.get(key);
    if (!fold) {
      const label = date.toLocaleDateString("en-GB", { month: "long", year: "numeric" });
      fold = { key, label, reviews: [] };
      folds.set(key, fold);
    }
    fold.reviews.push(review);
  }
  return { open, reports, submitted: recent, older: [...folds.values()] };
}
