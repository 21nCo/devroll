import type { ExportReadyPaths, ExportReadyScope } from "@diffpanel/storage/reviews";
import type { ReviewDecisions } from "diffpanel";
import {
  buildExport, ExportError, writeExport,
  type ExportFileNames, type ExportRequest, type ExportServices, type ExportSource,
} from "./export.js";

export interface ExportNotificationTarget extends ExportSource {
  recordExportReady?(
    reviewId: string,
    revision: number,
    scope: ExportReadyScope,
    paths: ExportReadyPaths,
    options?: { sourceSubmitSequence?: number },
  ): Promise<number>;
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
  options: {
    sourceSubmitSequence?: number;
    serializePublish?: <T>(task: () => Promise<T>) => Promise<T>;
    isSuperseded?: () => boolean;
  } = {},
): Promise<CompletedExport | undefined> {
  const built = await buildExport(store, exports.renderer, request, exports.now);
  const publish = async (): Promise<CompletedExport | undefined> => {
    if (options.isSuperseded?.()) return undefined;
    const { directory, paths } = await writeExport(built, exports.directory);
    const cursor = await store.recordExportReady?.(
      request.reviewId,
      built.revision,
      exportScopeFor(request.reportId),
      paths,
      options.sourceSubmitSequence === undefined ? undefined : { sourceSubmitSequence: options.sourceSubmitSequence },
    );
    return { revision: built.revision, directory, files: built.files, paths, cursor };
  };
  return options.serializePublish ? options.serializePublish(publish) : publish();
}

/**
 * Runs the automatic whole-review bundle export on Submit when the review holds at least one report item,
 * writing both files and emitting `export_ready`. Renders from the committed Submit decisions snapshot so a
 * concurrent reopen cannot alter the bundle, skips superseded Submits before writing, skips reviews without
 * report items, and never fails a committed Submit.
 */
export async function exportOnSubmit(
  store: ExportNotificationTarget,
  exports: ExportServices,
  reviewId: string,
  revision: number,
  committedDecisions: ReviewDecisions,
  options: {
    sourceSubmitSequence?: number;
    serializePublish?: <T>(task: () => Promise<T>) => Promise<T>;
    isSuperseded?: () => boolean;
  } = {},
): Promise<number | undefined> {
  try {
    const review = await store.getReview(reviewId, revision);
    if (!review || !review.request.items.some((item) => item.type === "report")) return undefined;
    const snapshotTarget: ExportNotificationTarget = {
      getReview: async () => ({ request: review.request, decisions: committedDecisions }),
      recordExportReady: store.recordExportReady?.bind(store),
    };
    const result = await exportAndNotify(snapshotTarget, exports, { reviewId, revision }, options);
    return result?.cursor;
  } catch (error) {
    if (!(error instanceof ExportError && error.code === "renderer-missing")) exports.onError?.(error);
    return undefined;
  }
}
