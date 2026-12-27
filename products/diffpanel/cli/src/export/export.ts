import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDecisionItem, type ReviewDecisions, type ReviewRequest } from "diffpanel";
import type { ScreenshotSource } from "./screenshots.js";

// One export, made the same way for `diffpanel export` and the serve endpoint: the review as stored, rendered by the
// web package's export renderer (built into dist/web/export), to a self-contained page and the JSON file behind it.

/** What the web package's `renderExport` takes, as far as this package uses it. */
export interface ExportRenderInput {
  request: ReviewRequest;
  decisions: ReviewDecisions;
  exportedAt: string;
  reportId?: string;
  revisioned: true;
  /** What `inlineScreenshots` answered. */
  screenshots?: unknown;
}

export interface ExportFileNames {
  html: string;
  json: string;
}

export interface ExportRenderer {
  /** Reads the screenshots the export shows, each once, into data the page carries. */
  inlineScreenshots?(input: ExportRenderInput, open: () => Promise<ScreenshotSource>): Promise<unknown>;
  renderExport(input: ExportRenderInput): { html: string; json: string; files: ExportFileNames };
}

export interface ExportSource {
  getReview(reviewId: string, revision?: number): Promise<{ request: ReviewRequest; decisions: ReviewDecisions } | null>;
}

export type ExportErrorCode = "review-not-found" | "unknown-item" | "not-a-report" | "renderer-missing";

export class ExportError extends Error {
  constructor(readonly code: ExportErrorCode, message: string) {
    super(message);
    this.name = "ExportError";
  }
}

/** Loads the renderer from a built review app folder (`dist/web`), once, when the first export needs it. */
export function rendererFrom(webDirectory: string): () => Promise<ExportRenderer> {
  let loaded: Promise<ExportRenderer> | undefined;
  const renderPath = join(webDirectory, "export", "render.js");
  return () => loaded ??= import(pathToFileURL(renderPath).href).then(
    (module: ExportRenderer) => module,
    (error: NodeJS.ErrnoException) => {
      loaded = undefined;
      // Only when render.js itself is missing: one of its own imports being gone is another failure, and says so.
      if (error.code === "ERR_MODULE_NOT_FOUND" && error.message.startsWith(`Cannot find module '${renderPath}'`)) {
        throw new ExportError("renderer-missing", "The export renderer is not built. Run `pnpm --filter @diffpanel/web build` and build this package again.");
      }
      throw error;
    },
  );
}

/** What the serve endpoint needs to export: the renderer, the clock, and the folder a written export goes to. */
export interface ExportServices {
  renderer: () => Promise<ExportRenderer>;
  now: () => Date;
  directory: string;
  /** Opens the image library the screenshots are read from. Without it, a page shows its screenshots as missing. */
  screenshots?: () => Promise<ScreenshotSource>;
  /** Receives non-fatal automatic export errors (for example, a disk failure after Submit). */
  onError?: (error: unknown) => void;
}

export interface ExportRequest {
  reviewId: string;
  /** Export this report alone; leave it out for the whole review. */
  reportId?: string;
  /** The revision to export; the latest when left out. */
  revision?: number;
}

export interface BuiltExport {
  revision: number;
  /** The page. The first call reads and encodes its screenshots, which the JSON file does not need. */
  html: () => Promise<string>;
  json: string;
  files: ExportFileNames;
}

export async function buildExport(
  source: ExportSource, load: () => Promise<ExportRenderer>, { reviewId, reportId, revision }: ExportRequest, now: () => Date = () => new Date(),
  openScreenshots?: () => Promise<ScreenshotSource>,
): Promise<BuiltExport> {
  const review = await source.getReview(reviewId, revision);
  if (!review) {
    throw new ExportError("review-not-found", revision === undefined
      ? `There is no review "${reviewId}".`
      : `There is no revision ${revision} of review "${reviewId}".`);
  }
  const { request, decisions } = review;
  if (reportId !== undefined) {
    const item = request.items.find((entry) => entry.id === reportId);
    if (!item) throw new ExportError("unknown-item", `Review "${reviewId}" has no item "${reportId}".`);
    if (isDecisionItem(item)) {
      throw new ExportError("not-a-report", `Item "${reportId}" is a decision, not a report: only a report can be exported on its own.`);
    }
  }
  const { renderExport, inlineScreenshots } = await load();
  const input: ExportRenderInput = {
    request, decisions, exportedAt: now().toISOString(), revisioned: true, ...(reportId === undefined ? {} : { reportId }),
  };
  const result = renderExport(input);
  const page = async () => {
    if (!openScreenshots || !inlineScreenshots) return result.html;
    let opened = false;
    const screenshots = await inlineScreenshots(input, () => { opened = true; return openScreenshots(); });
    // The library is opened only for a page that shows screenshots; any other page is already whole.
    return opened ? renderExport({ ...input, screenshots }).html : result.html;
  };
  let html: Promise<string> | undefined;
  return {
    revision: request.revision, json: result.json, files: result.files,
    // A failed read is not kept, so the next call tries again.
    html: () => html ??= page().catch((error: unknown) => { html = undefined; throw error; }),
  };
}

export interface ExportFileSystem {
  writeFile: typeof writeFile;
  rename: typeof rename;
}

export interface WrittenExport {
  directory: string;
  paths: ExportFileNames;
}

/**
 * Writes both files into `directory` (made when missing). Each is written under a temporary name in the same folder and
 * renamed into place, so an earlier export of the same revision is replaced file by file, never half written, and a
 * failed write leaves no temporary file behind. The two renames are not one step: if the process stops between them,
 * or two exports of one target overlap, the page may sit beside the source of another export of the same revision;
 * each file is still whole and valid.
 */
export async function writeExport(
  built: Pick<BuiltExport, "json" | "files"> & { html: string }, directory: string, fs: ExportFileSystem = { writeFile, rename },
): Promise<WrittenExport> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const entries = [
    { name: built.files.html, data: built.html },
    { name: built.files.json, data: built.json },
  ].map(({ name, data }) => ({ data, path: join(target, name), temporary: join(target, `.${name}.${randomBytes(6).toString("hex")}.tmp`) }));
  try {
    for (const { data, temporary } of entries) await fs.writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    for (const { temporary, path } of entries) await fs.rename(temporary, path);
  } finally {
    await Promise.all(entries.map(({ temporary }) => rm(temporary, { force: true })));
  }
  const [html, json] = entries;
  return { directory: dirname(html!.path), paths: { html: html!.path, json: json!.path } };
}
