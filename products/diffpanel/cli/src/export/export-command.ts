import { access } from "node:fs/promises";
import { join } from "node:path";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { buildExport, ExportError, writeExport, type ExportRenderer, type ExportSource } from "./export.js";

export interface ExportCommandOptions {
  reviewId: string;
  /** Export this report alone. */
  report?: string;
  /** The folder to write to; the `exports` folder of the Diffpanel data directory when left out. */
  out?: string;
}

export interface ExportCommandDependencies {
  home?: string;
  /** Loads the export renderer, which the web package builds into this package's `dist/web/export`. */
  renderer: () => Promise<ExportRenderer>;
  now?: () => Date;
  /** Opens the review library for reading. */
  open?: (home: string) => Promise<ExportSource & { close(): Promise<void> }>;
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

/** `diffpanel export <reviewId>`: writes `<reviewId>-r<revision>[-<itemId>].html` and `.json`, and returns the two paths, one per line. */
export async function runExport(options: ExportCommandOptions, dependencies: ExportCommandDependencies): Promise<string> {
  const { home = defaultDiffpanelHome(), renderer, now, open = (folder) => openLibrary(folder, options.reviewId) } = dependencies;
  const store = await open(home);
  try {
    const built = await buildExport(store, renderer, { reviewId: options.reviewId, reportId: options.report }, now);
    const { paths } = await writeExport(built, options.out ?? join(home, "exports"));
    return `${paths.html}\n${paths.json}\n`;
  } finally {
    await store.close();
  }
}
