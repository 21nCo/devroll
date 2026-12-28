import { access } from "node:fs/promises";
import { join } from "node:path";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { exportAndNotify, repeatZipSummary, type ExportNotificationTarget } from "./backup.js";
import { ExportError, type ExportRenderer } from "./export.js";
import { librarySource } from "./screenshots.js";

export interface ExportCommandOptions {
  reviewId: string;
  /** Export this report alone. */
  report?: string;
  /** The folder to write to; the `exports` folder of the Diffpanel data directory when left out. */
  out?: string;
  /** Print the result as JSON: the files, the form and how many screenshots it holds. */
  json?: boolean;
}

export interface ExportCommandDependencies {
  home?: string;
  /** Loads the export renderer, which the web package builds into this package's `dist/web/export`. */
  renderer: () => Promise<ExportRenderer>;
  now?: () => Date;
  /** Opens the review library for reading and recording `export_ready`. */
  open?: (home: string) => Promise<ExportNotificationTarget & { close(): Promise<void> }>;
}

/** Opens the review library, but never makes one: with no library there is no review to export. */
async function openLibrary(home: string, reviewId: string) {
  try {
    await access(join(home, "reviews.sqlite"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ExportError("review-not-found", `There is no review "${reviewId}": ${home} holds no review library.`);
    throw error;
  }
  return ReviewStore.open(home);
}

/** Saves the export, records `export_ready`, and prints the actual paths. */
export async function runExport(options: ExportCommandOptions, dependencies: ExportCommandDependencies): Promise<string> {
  const { home = defaultDiffpanelHome(), renderer, now = () => new Date(), open = (folder) => openLibrary(folder, options.reviewId) } = dependencies;
  const store = await open(home);
  try {
    const exported = (await exportAndNotify(
      store,
      { renderer, now, directory: options.out ?? join(home, "exports"), screenshots: () => librarySource(home) },
      { reviewId: options.reviewId, reportId: options.report },
    ))!;
    const { revision, directory, files, paths, form, screenshots, imageBytes } = exported;
    if (options.json) {
      return `${JSON.stringify({ reviewId: options.reviewId, revision, directory, files, paths, form, screenshots, imageBytes }, null, 2)}\n`;
    }
    const summary = await repeatZipSummary(exported);
    const lines = [paths.html, paths.json];
    if (summary) lines.push(summary);
    return lines.join("\n") + "\n";
  } finally {
    await store.close();
  }
}
