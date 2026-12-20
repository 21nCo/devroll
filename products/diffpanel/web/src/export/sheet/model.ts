import { isDecisionItem } from "diffpanel";
import type { StoredReview } from "../../lib/api";
import { isReportItem } from "../../reports/model";
import { exportFiles, type ExportFiles } from "../model";

/** What an export holds: the whole review, or one of its reports. */
export type ExportChoice = "review" | "report";

export interface ExportPlan {
  files: ExportFiles;
  reports: number;
  decisions: number;
  /** The report an export of this scope holds alone. */
  reportId?: string;
}

/** The files and the contents of an export of this scope, worked out the way the command and the daemon do. */
export function exportPlan({ request }: Pick<StoredReview, "request">, choice: ExportChoice, reportId?: string): ExportPlan {
  const one = choice === "report" ? reportId : undefined;
  return {
    files: exportFiles({ request, reportId: one, revisioned: true }),
    reports: one === undefined ? request.items.filter(isReportItem).length : 1,
    decisions: one === undefined ? request.items.filter(isDecisionItem).length : 0,
    reportId: one,
  };
}
