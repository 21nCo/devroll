import type { ExportReadyPaths, ExportReadyScope } from "@diffpanel/storage/reviews";
import {
  buildExport, ExportError, writeExport,
  type ExportFileNames, type ExportRequest, type ExportServices, type ExportSource,
} from "./export.js";

export interface ExportNotificationTarget extends ExportSource {
  recordExportReady?(reviewId: string, revision: number, scope: ExportReadyScope, paths: ExportReadyPaths): Promise<number>;
}

export interface CompletedExport {
  revision: number;
  directory: string;
  files: ExportFileNames;
  paths: ExportFileNames;
  cursor?: number;
}

export function exportScopeFor(reportId?: string): ExportReadyScope {
  return reportId === undefined ? { kind: "review" } : { kind: "report", itemId: reportId };
}

/** Builds, writes both export files to disk, and records `export_ready` in the review's event stream. */
export async function exportAndNotify(
  store: ExportNotificationTarget,
  exports: ExportServices,
  request: ExportRequest,
): Promise<CompletedExport> {
  const built = await buildExport(store, exports.renderer, request, exports.now);
  const { directory, paths } = await writeExport(built, exports.directory);
  const cursor = await store.recordExportReady?.(request.reviewId, built.revision, exportScopeFor(request.reportId), paths);
  return { revision: built.revision, directory, files: built.files, paths, cursor };
}

/**
 * Runs the automatic whole-review bundle export on Submit when the review holds at least one report item,
 * writing both files and emitting `export_ready`. Reviews without report items are skipped, and export failures
 * never roll back or fail an already committed Submit.
 */
export async function exportOnSubmit(
  store: ExportNotificationTarget,
  exports: ExportServices,
  reviewId: string,
  revision: number,
): Promise<number | undefined> {
  const review = await store.getReview(reviewId, revision);
  if (!review || !review.request.items.some((item) => item.type === "report")) return undefined;
  try {
    const result = await exportAndNotify(store, exports, { reviewId, revision });
    return result.cursor;
  } catch (error) {
    if (!(error instanceof ExportError && error.code === "renderer-missing")) exports.onError?.(error);
    return undefined;
  }
}
