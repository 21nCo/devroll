import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { withFileLock } from "@devfn/ports";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import { isDecisionItem, type ReviewDecisions, type ReviewRequest } from "diffpanel";
import { sha256 } from "diffpanel/node";

// One export, made the same way for `diffpanel export` and the serve endpoint: the review as stored, rendered by the
// web package's export renderer (built into dist/web/export), to a self-contained page and the JSON file behind it.

/** What the web package's `renderExport` takes, as far as this package uses it. */
export interface ExportRenderInput {
  request: ReviewRequest;
  decisions: ReviewDecisions;
  exportedAt: string;
  reportId?: string;
  revisioned: true;
}

export interface ExportFileNames {
  html: string;
  json: string;
}

export interface ExportRenderer {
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
  html: string;
  json: string;
  files: ExportFileNames;
}

export async function buildExport(
  source: ExportSource, load: () => Promise<ExportRenderer>, { reviewId, reportId, revision }: ExportRequest, now: () => Date = () => new Date(),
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
  const { renderExport } = await load();
  const result = renderExport({
    request, decisions, exportedAt: now().toISOString(), revisioned: true, ...(reportId === undefined ? {} : { reportId }),
  });
  return { revision: request.revision, html: result.html, json: result.json, files: result.files };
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
 * renamed into place, so an earlier export of the same revision is never half written, and a failed write leaves no
 * temporary file behind. A lock per target name, held for the two renames only, keeps the pair of one export together
 * when another process exports the same target. When the second rename fails, the earlier page is put back, or the new
 * one is removed when there was none; an earlier page that cannot be put back stays in the folder under its temporary
 * name, so that it is not lost. The renames are still not one step: a process killed between them leaves the page
 * of one export beside the source of another until the next export replaces both.
 */
export async function writeExport(
  built: Pick<BuiltExport, "html" | "json" | "files">, directory: string, fs: ExportFileSystem = { writeFile, rename },
): Promise<WrittenExport> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const entries = [
    { name: built.files.html, data: built.html },
    { name: built.files.json, data: built.json },
  ].map(({ name, data }) => ({ data, path: join(target, name), temporary: temporaryPath(target, name) }));
  const [html, json] = entries;
  const earlier = temporaryPath(target, built.files.html);
  let keepEarlier = false;
  try {
    for (const { data, temporary } of entries) await fs.writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    await withTargetLock(target, built.files.html, async () => {
      const replaces = await copyIfPresent(html!.path, earlier);
      await fs.rename(html!.temporary, html!.path);
      try {
        await fs.rename(json!.temporary, json!.path);
      } catch (error) {
        // The first error is the one to report, also when the page cannot be put back.
        await (replaces ? fs.rename(earlier, html!.path) : rm(html!.path, { force: true })).catch(() => { keepEarlier = replaces; });
        throw error;
      }
    });
  } finally {
    const leftovers = entries.map(({ temporary }) => temporary);
    if (!keepEarlier) leftovers.push(earlier);
    await Promise.all(leftovers.map((path) => rm(path, { force: true })));
  }
  return { directory: dirname(html!.path), paths: { html: html!.path, json: json!.path } };
}

function temporaryPath(directory: string, name: string): string {
  return join(directory, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
}

/** Copies `from` to the new file `to`; false when there is no `from`. */
async function copyIfPresent(from: string, to: string): Promise<boolean> {
  try {
    await copyFile(from, to, constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** What `link` fails with on a drive without hard links (exFAT, for example), which the lock needs; Windows says EISDIR. */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EISDIR"]);

/**
 * Runs `action` while no other process of this user exports `name` into `target`. The lock is in the target folder, or
 * in the user's own Diffpanel folder when the drive of the target cannot hold it.
 */
async function withTargetLock(target: string, name: string, action: () => Promise<void>): Promise<void> {
  let entered = false;
  const run = () => {
    entered = true;
    return action();
  };
  // A digest, because the lock adds a suffix of its own when it is released, which a long file name leaves no room for.
  const lockName = (value: string) => `.${sha256(value).slice(0, 32)}.lock`;
  try {
    return await withReleasedLock(join(target, lockName(name)), run);
  } catch (error) {
    if (entered || !NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  // Not the library folder in use: the app and the command may use different ones and still export to one target.
  const locks = join(defaultDiffpanelHome({ APPDATA: process.env.APPDATA }), "export-locks");
  await mkdir(locks, { recursive: true, mode: 0o700 });
  await withReleasedLock(join(locks, lockName(join(await realpath(target), name))), run);
}

const RELEASE_ATTEMPTS = 10;
const RELEASE_RETRY_MS = 100;

/**
 * `withFileLock`, and the lock is really gone afterwards. That function ignores a failed release, and a lock left behind
 * by a process that lives on, such as the app, would block every later export of the target.
 */
async function withReleasedLock(lock: string, action: () => Promise<void>): Promise<void> {
  let owner: string | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await withFileLock(lock, async () => {
      owner = await readFile(join(lock, "owner.json"), "utf8");
      await action();
    });
  } catch (error) {
    failure = { error };
  }
  try {
    if (owner !== undefined) await releaseIfHeld(lock, owner);
  } catch (error) {
    failure ??= { error };
  }
  if (failure) throw failure.error;
}

/** Moves the lock aside while it still records `owner`. Nobody else can take it: its owner, this process, is alive. */
async function releaseIfHeld(lock: string, owner: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (await readFile(join(lock, "owner.json"), "utf8") !== owner) return;
      // The name withFileLock uses too, so that a later release removes what cannot be removed now.
      const released = `${lock}.released.${randomBytes(6).toString("hex")}`;
      await rename(lock, released);
      await rm(released, { recursive: true, force: true }).catch(() => undefined);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (attempt === RELEASE_ATTEMPTS) throw error;
      await delay(RELEASE_RETRY_MS);
    }
  }
}
