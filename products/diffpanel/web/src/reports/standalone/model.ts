import type { ReviewReportItem, ReviewRequest } from "diffpanel";
import type { ReviewSummary, StoredReview } from "../../lib/api";

export function standaloneLabel(report: ReviewReportItem["report"] | undefined): string {
  return report?.series ? `Part of the series ${report.series.title}` : "Standalone report";
}

/** A review is a standalone report when its one item is a report and it belongs to no bundle. */
export function standaloneReport(request: ReviewRequest): ReviewReportItem | undefined {
  const [only] = request.items;
  return request.items.length === 1 && only?.type === "report" && !request.bundle ? only : undefined;
}

/**
 * A listed review with no decision items is read, not decided: a standalone report or a bundle of reports. An older
 * daemon sends no count; its reviews stay in the decision lists.
 */
export const isReportSummary = ({ decisionItems }: ReviewSummary) => decisionItems === 0;

export interface ReceiptState {
  read: boolean;
  acknowledged: boolean;
}

/** What the standalone report's header says about the owner's receipt. */
export function receiptState({ request, decisions }: StoredReview): ReceiptState {
  const report = standaloneReport(request);
  const receipt = report && decisions.reports?.find((entry) => entry.itemId === report.id);
  return { read: !!receipt?.readAt, acknowledged: !!receipt?.acknowledgedAt };
}
