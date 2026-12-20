import type { ReviewReportItem, ReviewRequestItem } from "diffpanel";
import type { ItemDestination } from "../../lib/route";
import { isReportItem } from "../model";

export interface ItemNavigation {
  destination?: ItemDestination;
  backTo?: string;
  open: (destination: ItemDestination, from: string | null, linked: boolean) => void;
  back: () => void;
}

/** The current report and its parents, ordered from the root of the bundle. */
export function reportTrail(report: ReviewReportItem, items: readonly ReviewRequestItem[]): ReviewReportItem[] {
  const byId = new Map(items.filter(isReportItem).map((item) => [item.id, item]));
  const seen = new Set<string>();
  const trail: ReviewReportItem[] = [];
  let current: ReviewReportItem | undefined = report;
  while (current && !seen.has(current.id)) {
    trail.push(current);
    seen.add(current.id);
    current = current.report.parent === undefined ? undefined : byId.get(current.report.parent);
  }
  return trail.reverse();
}
