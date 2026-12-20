import { isReportSummary } from "../reports/standalone/model.js";
import type { ReviewSummary } from "./api.js";

export interface MonthFold {
  /** YYYY-MM in local time. */
  key: string;
  label: string;
  reviews: ReviewSummary[];
}

export interface SidebarGroups {
  /** Open reviews, newest first. */
  open: ReviewSummary[];
  /** Reviews with no decision items, standalone reports and report bundles, newest first. */
  reports: ReviewSummary[];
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

export function groupReviews(reviews: readonly ReviewSummary[], filter = "", now = new Date()): SidebarGroups {
  const matching = reviews.filter((review) => matchesFilter(review, filter));
  const reports = matching.filter(isReportSummary).sort((a, b) => newestFirst(time(a.createdAt), time(b.createdAt)));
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
