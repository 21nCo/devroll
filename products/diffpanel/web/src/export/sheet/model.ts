import { isDecisionItem } from "diffpanel";
import type { StoredReview } from "../../lib/api";
import { isReportItem } from "../../reports/model";
import { exportFiles, exportScope, IMAGE_BUDGET, type ExportFiles, type ExportForm } from "../model";
import { screenshotBlocks } from "../screenshots/model";

/** What an export holds: the whole review, or one of its reports. */
export type ExportChoice = "review" | "report";

export interface ExportPlan {
  files: ExportFiles;
  reports: number;
  decisions: number;
  /** The report an export of this scope holds alone. */
  reportId?: string;
  /** Whether it shows screenshots, whose size decides between one file and a bundle. */
  screenshots: boolean;
}

/** The files and the contents of an export of this scope, worked out the way the command and the daemon do. */
export function exportPlan({ request }: Pick<StoredReview, "request">, choice: ExportChoice, reportId?: string): ExportPlan {
  const one = choice === "report" ? reportId : undefined;
  return {
    files: exportFiles({ request, reportId: one, revisioned: true }),
    reports: one === undefined ? request.items.filter(isReportItem).length : 1,
    decisions: one === undefined ? request.items.filter(isDecisionItem).length : 0,
    reportId: one,
    screenshots: screenshotBlocks(exportScope({ request, reportId: one })).some(({ shots }) => shots.length > 0),
  };
}

const LIMIT = `${IMAGE_BUDGET / 1_000_000} MB`;
function size(bytes: number): string {
  if (bytes < 100_000) return "less than 0.1 MB";
  const rounded = `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes > IMAGE_BUDGET && rounded === `${(IMAGE_BUDGET / 1_000_000).toFixed(1)} MB`) return `just over ${LIMIT}`;
  return rounded;
}

/** Which form the export has and why; the rule itself while the size is not known. */
export function formReason(form: ExportForm | undefined, checking = false): string {
  if (!form) return `${checking ? "Checking the size of the images. " : ""}Up to ${LIMIT} of images stay inside one HTML file; more make it a ZIP file.`;
  const { screenshots, imageBytes } = form;
  if (screenshots === 0) return "One file: the image library has none of its screenshots.";
  const noun = screenshots === 1 ? "screenshot" : "screenshots";
  const images = `the images of its ${screenshots} ${noun} take ${size(imageBytes)}`;
  return form.form === "bundle" ? `ZIP file, because ${images}. One file holds up to ${LIMIT}.` : `One file, because ${images}. Over ${LIMIT} it becomes a ZIP file.`;
}
