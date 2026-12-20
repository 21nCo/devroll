import type { SeriesInstance, SeriesList } from "../../lib/api";

/** The instances of the series dated before this one, newest first. A report with no date has no earlier ones. */
export function earlierInstances(list: SeriesList, date: string | undefined): SeriesInstance[] {
  if (date === undefined) return [];
  return list.instances.filter((instance) => instance.date < date).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** An instance date such as "2026-01-05" as "5 Jan 2026", without a time zone shifting the day. */
export function formatInstanceDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** The first instances listed before "Show all". */
export const SERIES_PREVIEW = 10;
