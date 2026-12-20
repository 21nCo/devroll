import type { SeriesInstance, SeriesList } from "../../lib/api";

/** The instances of the series dated before this one, newest first. A report with no date has no earlier ones. */
export function earlierInstances(list: SeriesList, date: string | undefined): SeriesInstance[] {
  if (date === undefined) return [];
  return list.instances.filter((instance) => instance.date < date).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An instance date such as "2026-01-05" as "5 Jan 2026", from its own digits so no time zone or era moves the day or year. */
export function formatInstanceDate(date: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = parts ? MONTHS[Number(parts[2]) - 1] : undefined;
  return parts && month ? `${Number(parts[3])} ${month} ${Number(parts[1])}` : date;
}

/** The first instances listed before "Show all". */
export const SERIES_PREVIEW = 10;
