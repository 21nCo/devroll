import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ExportReadyPaths, ExportReadyScope } from "@diffpanel/storage/reviews";
import type { ReviewDecisions } from "diffpanel";
import {
  buildExport, ExportError, writeBundle, writeExport,
  type ExportFileNames, type ExportForm, type ExportRequest, type ExportServices, type ExportSource,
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

export interface CompletedExport extends ExportForm {
  revision: number;
  directory: string;
  files: ExportFileNames;
  paths: ExportFileNames;
  reviewPrefix?: string;
  missingAllScreenshots?: true;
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
  // Remember the decisions each build rendered, so publication can tell when the stored review has moved on since.
  let rendered: string | undefined;
  const source: ExportSource = {
    getReview: async (reviewId, revision) => {
      const review = await store.getReview(reviewId, revision);
      rendered = review ? JSON.stringify(review.decisions) : undefined;
      return review;
    },
  };
  const build = async (wanted: ExportRequest) => {
    const { revision, json, files, page, incompleteScreenshots, reviewPrefix } = await buildExport(source, exports.renderer, wanted, exports.now, exports.screenshots);
    // The page reads and encodes the screenshots, which takes long and is of no use when a newer Submit makes its own.
    if (options.isSuperseded?.()) return undefined;
    const { name, data, ...form } = await page();
    const missingAllScreenshots = form.screenshots === 0 && await incompleteScreenshots();
    return { revision, json, files: { ...files, html: name }, html: data, form, missingAllScreenshots, reviewPrefix };
  };
  const first = await build(request);
  if (!first) return undefined;
  let built = first;
  const publish = async (): Promise<CompletedExport | undefined> => {
    if (options.isSuperseded?.()) return undefined;
    // An export that waited its turn behind another (for example a Submit) renders again when the stored decisions
    // changed meanwhile, so an older snapshot never replaces the files a newer one just published.
    const current = await store.getReview(request.reviewId, built.revision);
    if (current && JSON.stringify(current.decisions) !== rendered) {
      const again = await build({ ...request, revision: built.revision });
      if (!again || options.isSuperseded?.()) return undefined;
      built = again;
    }
    const { html, json, files: proposed } = built;
    const { directory, paths } = typeof html === "string"
      ? await writeExport({ html, json, files: proposed }, exports.directory)
      : await writeBundle({ html, json, files: proposed }, exports.directory);
    const cursor = await store.recordExportReady?.(
      request.reviewId,
      built.revision,
      exportScopeFor(request.reportId),
      paths,
      options.sourceSubmitSequence === undefined ? undefined : { sourceSubmitSequence: options.sourceSubmitSequence },
    );
    return {
      revision: built.revision, directory, files: { html: basename(paths.html), json: basename(paths.json) }, paths,
      cursor, reviewPrefix: built.reviewPrefix, ...built.form,
      ...(built.missingAllScreenshots ? { missingAllScreenshots: true } : {}),
    };
  };
  return options.serializePublish ? options.serializePublish(publish) : publish();
}

// After the exact review prefix: revision, optional report and pair number, then a file extension.
// A review name that itself contains a revision marker ends in a hash, before its real revision.
const EXPORT_SUFFIX = /^\d+(?:-[A-Za-z0-9._-]+(?:~[0-9a-f]{8})?)?(?: \(\d+\))?\.(?:html|json|zip(?:\.json)?)$/;

/** Folder totals after another ZIP of the same review. The listing is only informational. */
export async function repeatZipSummary({ form, directory, files, reviewPrefix }: CompletedExport): Promise<string | undefined> {
  if (form !== "bundle" || !reviewPrefix) return undefined;
  try {
    const names = (await readdir(directory)).filter((name) => name.startsWith(reviewPrefix) && EXPORT_SUFFIX.test(name.slice(reviewPrefix.length)));
    const entries = await Promise.all(names.map(async (name) => {
      try {
        const file = await lstat(join(directory, name));
        return file.isFile() ? { name, bytes: file.size } : undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }));
    const exports = entries.filter((entry) => entry !== undefined);
    if (!exports.some(({ name }) => name !== files.html && name.endsWith(".zip"))) return undefined;
    const bytes = exports.reduce((total, entry) => total + entry.bytes, 0);
    return `${exports.length} export files for this review (${bytes} bytes total).`;
  } catch {
    return undefined;
  }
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
    if (result && exports.onSummary) {
      const summary = await repeatZipSummary(result);
      if (summary) await exports.onSummary(summary);
    }
    return result?.cursor;
  } catch (error) {
    if (!(error instanceof ExportError && error.code === "renderer-missing")) exports.onError?.(error);
    return undefined;
  }
}
