import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { withFileLock } from "@devroll/dev/ports";
import { processBirthSignature, processIdentityStatus } from "@devroll/dev/processes";
import { isDecisionItem, type ReviewDecisions, type ReviewRequest } from "diffpanel";
import { sha256 } from "diffpanel/node";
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

/** The form of an export, and what decided it. */
export interface ExportForm {
  /** One HTML file or, when its images are over 25 MB, a ZIP file with `review.html` and `assets/`. */
  form: "file" | "bundle";
  /** How many screenshots the export holds. One that several views show counts once; a missing one does not count. */
  screenshots: number;
  /** The size of its images, as exported. */
  imageBytes: number;
}

export interface ExportFileNames {
  /** The page or, for a bundle, the ZIP file that holds it. */
  html: string;
  json: string;
}

export interface ExportRenderer {
  /** Reads the screenshots the export shows, each once, into data the page carries. */
  inlineScreenshots?(input: ExportRenderInput, open: () => Promise<ScreenshotSource>, signal?: AbortSignal): Promise<unknown>;
  /** Describes the export from the encoded images without rendering its page or ZIP. */
  screenshotForm?(screenshots: unknown): ExportForm;
  /** The filename prefix shared by exports of this review, from the same rules as `files`. */
  exportReviewPrefix?(reviewId: string): string;
  /** `bundle` is the ZIP file, when the export is one. */
  renderExport(input: ExportRenderInput): { html: string; json: string; files: ExportFileNames; bundle?: Uint8Array } & Partial<ExportForm>;
}

export interface ExportSource {
  getReview(reviewId: string, revision?: number): Promise<{ request: ReviewRequest; decisions: ReviewDecisions } | null>;
}

export type ExportErrorCode = "review-not-found" | "unknown-item" | "not-a-report" | "renderer-missing" | "hard-links-unavailable";

export class ExportError extends Error {
  constructor(readonly code: ExportErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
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
  /** Logs the folder totals after a repeated automatic ZIP export. */
  onSummary?: (summary: string) => void | Promise<void>;
}

export interface ExportRequest {
  reviewId: string;
  /** Export this report alone; leave it out for the whole review. */
  reportId?: string;
  /** The revision to export; the latest when left out. */
  revision?: number;
}

/** The file a reader opens: the page, or the ZIP file that holds it. */
export interface ExportPage extends ExportForm {
  name: string;
  data: string | Uint8Array;
}

export interface BuiltExport {
  revision: number;
  /** The page's own text, in a bundle too. The first call of this or `page` reads and encodes its screenshots, which the JSON file does not need. */
  html: () => Promise<string>;
  /** What to save or send as the page, and how many screenshots it holds. */
  page: (retryIncomplete?: boolean, signal?: AbortSignal) => Promise<ExportPage>;
  form: (retryIncomplete?: boolean, signal?: AbortSignal) => Promise<ExportForm & { incomplete?: boolean }>;
  /** Both answers of one click use the screenshot read selected by `share`. */
  downloadAttempt: (share: ShareScreenshotRead) => Pick<BuiltExport, "page" | "form">;
  /** Whether the image library lacked images or change masks for this page. */
  incompleteScreenshots: () => Promise<boolean>;
  json: string;
  reviewPrefix?: string;
  /** The names while the page is one file. `page` says when it is a ZIP file instead. */
  files: ExportFileNames;
}

export interface ExportScreenshotRead {
  screenshots: unknown;
  incomplete: boolean;
}

type ReadScreenshots = (signal?: AbortSignal) => Promise<ExportScreenshotRead>;
type ShareScreenshotRead = (read: ReadScreenshots) => Promise<ExportScreenshotRead>;

export async function buildExport(
  source: ExportSource, load: () => Promise<ExportRenderer>, { reviewId, reportId, revision }: ExportRequest, now: () => Date = () => new Date(),
  openScreenshots?: () => Promise<ScreenshotSource>,
  /** Shares an image read and tracks this request's interest in it. */
  share?: (read: ReadScreenshots, retryIncomplete: boolean, signal?: AbortSignal) => Promise<ExportScreenshotRead>,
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
  const renderer = await load();
  const { renderExport, inlineScreenshots, screenshotForm } = renderer;
  const input: ExportRenderInput = {
    request, decisions, exportedAt: now().toISOString(), revisioned: true, ...(reportId === undefined ? {} : { reportId }),
  };
  let result: ReturnType<typeof renderExport> | undefined;
  const base = () => result ??= renderExport(input);
  let read: Promise<ExportScreenshotRead> | undefined;
  let whole: { images: ExportScreenshotRead; page: ReturnType<typeof renderExport> } | undefined;
  let incompleteRead = false;
  const loadScreenshots: ReadScreenshots = async (signal) => {
    if (!openScreenshots || !inlineScreenshots) return { screenshots: undefined, incomplete: false };
    let opened = false;
    let incomplete = false;
    const screenshots = await inlineScreenshots(input, async () => {
      opened = true;
      const source = await openScreenshots();
      // A string is the reason the library cannot give an image it holds.
      const rememberMissing = <T>(value: T | null): T | null => {
        if (value === null || typeof value === "string") incomplete = true;
        return value;
      };
      return {
        image: (ref) => source.image(ref).then(rememberMissing),
        diff: (before, after) => source.diff(before, after).then(rememberMissing),
        close: () => source.close(),
      };
    }, signal);
    return { screenshots: opened ? screenshots : undefined, incomplete };
  };
  const readScreenshots = (retryIncomplete = false, signal?: AbortSignal): Promise<ExportScreenshotRead> => {
    // Shared callers join the cache until the export has a complete read of its own.
    if (share) return read ?? share(loadScreenshots, retryIncomplete, signal).then((images) => {
      if (!images.incomplete) read ??= Promise.resolve(images);
      return images;
    });
    // Refresh just the images. The review, its decisions and the export timestamp still belong to this pair.
    if (retryIncomplete && incompleteRead) {
      read = undefined;
      whole = undefined;
      incompleteRead = false;
    }
    return read ??= loadScreenshots(signal).then((images) => {
      incompleteRead = images.incomplete;
      return images;
    }).catch((error: unknown) => { read = undefined; throw error; });
  };
  const rendered = async (reading = readScreenshots()) => {
    const images = await reading;
    if (images.screenshots === undefined) return base();
    if (whole?.images === images) return whole.page;
    const page = renderExport({ ...input, screenshots: images.screenshots });
    whole = { images, page };
    return page;
  };
  const page = async (images: Promise<ExportScreenshotRead>): Promise<ExportPage> => {
    const { html, bundle, files, form = "file", screenshots = 0, imageBytes = 0 } = await rendered(images);
    return { name: files.html, data: bundle ?? html, form, screenshots, imageBytes };
  };
  const form = async (images: Promise<ExportScreenshotRead>, preview: boolean) => {
    const info = screenshotForm ? images.then(({ screenshots }) => screenshotForm(screenshots)) : rendered(images);
    const [{ form = "file", screenshots = 0, imageBytes = 0 }, { incomplete }] = await Promise.all([info, images]);
    return { form, screenshots, imageBytes, ...(incomplete && preview ? { incomplete } : {}) };
  };
  return {
    revision: request.revision,
    get json() { return base().json; },
    get files() { return base().files; },
    reviewPrefix: renderer.exportReviewPrefix?.(request.reviewId),
    html: async () => (await rendered()).html,
    page: (retryIncomplete, signal) => page(readScreenshots(retryIncomplete, signal)),
    form: (retryIncomplete, signal) => form(readScreenshots(retryIncomplete, signal), !retryIncomplete),
    downloadAttempt: (share) => {
      const images = share((signal) => readScreenshots(true, signal));
      return { page: () => page(images), form: () => form(images, false) };
    },
    incompleteScreenshots: async () => (await readScreenshots()).incomplete,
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
 * renamed into place, so an earlier export of the same revision is never half written, and a failed write leaves no
 * temporary file behind. A lock per target name, held for the two renames only, keeps the pair of one export together
 * when another process exports the same target. When the second rename is known to have failed and the page is still the
 * one written here, the earlier page is put back, or the new one is removed when there was none. In any doubt nothing more
 * is changed. A page that is not back at its path stays in the folder under its temporary name, which the error
 * gives. The renames are still not one step: a process killed between them leaves the page of one export beside the source
 * of another until the next export replaces both.
 */
export async function writeExport(
  built: Pick<BuiltExport, "json" | "files"> & { html: string }, directory: string, fs: ExportFileSystem = { writeFile, rename },
): Promise<WrittenExport> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const entries = [
    { name: built.files.html, data: built.html },
    { name: built.files.json, data: built.json },
  ].map(({ name, data }) => ({ data, path: join(target, name), temporary: temporaryPath(target, name) }));
  const [html, json] = entries;
  const earlier = temporaryPath(target, built.files.html);
  // The page is moved aside to the name it was written under, which this export has to itself.
  const aside = html!.temporary;
  let keepEarlier = false;
  const made = new Set<string>();
  await thenRelease(async () => {
    // Only what this export made is removed at the end. A name that is taken can be the kept copy of an earlier export.
    for (const path of [aside, json!.temporary, earlier]) {
      await writeFile(path, "", { flag: "wx", mode: 0o600 });
      made.add(path);
    }
    for (const { data, temporary } of entries) await fs.writeFile(temporary, data, { mode: 0o600 });
    await withTargetLock(target, built.files.html, html!.temporary, async () => {
      const replaces = await copyIfPresent(html!.path, earlier);
      const pageFailure = await moveIntoPlace(html!, fs);
      const failure = pageFailure ?? await moveIntoPlace(json!, fs);
      if (!failure) return;
      const earlierPage = replaces ? await readFile(earlier).catch(() => undefined) : undefined;
      let undone = false;
      let found = "";
      if (!pageFailure && failure.notMoved) {
        // From here on this name can hold a page of somebody else.
        made.delete(aside);
        // A drive can move the page and still report a failure. It is only known not to be moved when it is still there.
        const moved = await fs.rename(html!.path, aside).then(() => true, async () => !await identity(html!.path));
        const file = await identity(aside);
        if (await contentAt(aside, html!.data) === "same") {
          made.add(aside);
          undone = replaces && await putBack(earlier, html!.path);
        } else if (file || moved) {
          if (await putBack(aside, html!.path)) made.add(aside);
          else found = ` The page that was found there is kept as ${aside}.`;
        }
      }
      // The copy is only given up when the earlier page is known to be at its path.
      keepEarlier = replaces && !undone && !(earlierPage && await contentAt(html!.path, earlierPage) === "same");
      if (!keepEarlier && !found) throw failure.error;
      const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
      throw new Error(`${reason}.${keepEarlier ? ` The earlier page is kept as ${earlier}.` : ""}${found}`, { cause: failure.error });
    });
  }, async () => {
    if (keepEarlier) made.delete(earlier);
    await Promise.all([...made].map((path) => rm(path, { force: true })));
  });
  return { directory: dirname(html!.path), paths: { html: html!.path, json: json!.path } };
}

function temporaryPath(directory: string, name: string): string {
  return join(directory, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
}

const BUNDLE_FS = { writeFile, link, rm };

/** Publishes a complete ZIP pair without replacing any directory entry. The JSON link claims the number. */
export async function writeBundle(
  built: { html: Uint8Array; json: string; files: ExportFileNames }, directory: string,
  fs: Pick<typeof BUNDLE_FS, "writeFile" | "link"> & Partial<Pick<typeof BUNDLE_FS, "rm">> = BUNDLE_FS,
): Promise<WrittenExport> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const temporary: string[] = [];
  const stem = built.files.html.slice(0, -".zip".length);
  let paths!: ExportFileNames;

  const stage = async (name: string, data: string | Uint8Array) => {
    const path = temporaryPath(target, name);
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
    temporary.push(path);
    await fs.writeFile(path, data, { mode: 0o600 });
    return path;
  };
  const sourceName = `${built.files.html}.json`;
  await thenRelease(async () => {
    const archive = await stage(built.files.html, built.html);
    let source = await stage(sourceName, built.json);

    for (let number = 1; ; number += 1) {
      const html = join(target, `${stem} (${number}).zip`);
      const json = `${html}.json`;
      if (await pathExists(html) || await pathExists(json)) continue;
      if (!await publishExclusive(source, json, fs.link)) continue;
      if (!await publishExclusive(archive, html, fs.link)) {
        // The first JSON now has a final name. Stage a fresh copy so edits to that orphan cannot affect the new pair.
        source = await stage(sourceName, built.json);
        continue;
      }
      paths = { html, json };
      return;
    }
  }, async () => {
    // Report the paths of a published pair even if its temporary names cannot be removed.
    const remove = fs.rm ?? rm;
    await Promise.allSettled(temporary.map((path) => remove(path, { force: true })));
  });
  return { directory: target, paths };
}

async function publishExclusive(temporary: string, path: string, publishLink: typeof link): Promise<boolean> {
  try {
    await publishLink(temporary, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code && NO_HARD_LINKS.has(code)) {
      throw new ExportError("hard-links-unavailable",
        `Cannot save a ZIP in ${dirname(path)}: this folder does not support hard links. Use --out to export to a folder on another drive.`,
        { cause: error });
    }
    throw error;
  }
}

/** A dangling symlink is also a taken name. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const READ_ATTEMPTS = 3;

/**
 * Renames a written file to its path; undefined when it is there. A drive can do that and still report a failure, so then
 * the file there decides. `notMoved` is true only when the rename is known not to have happened: something else, or
 * nothing, is at the path, and the written file is still under its temporary name. That also tells whether the folder is
 * still the same one.
 */
async function moveIntoPlace(
  { data, path, temporary }: { data: string; path: string; temporary: string }, fs: ExportFileSystem,
): Promise<{ error: unknown; notMoved: boolean } | undefined> {
  try {
    await fs.rename(temporary, path);
    return undefined;
  } catch (error) {
    const content = await contentAt(path, data);
    if (content === "same") return undefined;
    return { error, notMoved: content === "other" && await contentAt(temporary, data) === "same" };
  }
}

/** Compares the file at `path` with `data`. No file counts as "other"; one that stays unreadable is "unknown". */
async function contentAt(path: string, data: string | Buffer): Promise<"same" | "other" | "unknown"> {
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    try {
      return Buffer.from(data).equals(await readFile(path)) ? "same" : "other";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "other";
      await delay(RELEASE_RETRY_MS);
    }
  }
  return "unknown";
}

/** Tells one file from every other, also after a rename; undefined when there is none or it cannot be told. */
const identity = (path: string) => stat(path, { bigint: true }).then(({ dev, ino }) => `${dev} ${ino}`, () => undefined);

/** Copies `from` to `to`, a file of this export; false when there is no `from`. */
async function copyIfPresent(from: string, to: string): Promise<boolean> {
  try {
    await copyFile(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** What `link` fails with on a drive without hard links (exFAT, for example); Windows says EISDIR. */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EISDIR"]);

/**
 * Puts the page `from` at `to` as well, unless something is there: `link` and the "wx" flag both refuse then, and a rename
 * would replace it. The second is for a drive without hard links, where a failure can leave a part of the page at `to`.
 * `copyFile` would remove that, and with it a page that came in between. Never fails; false when it is not known to be there.
 */
async function putBack(from: string, to: string): Promise<boolean> {
  return link(from, to).catch(async (error: NodeJS.ErrnoException) => {
    if (!NO_HARD_LINKS.has(error.code ?? "")) throw error;
    await writeFile(to, await readFile(from), { flag: "wx", mode: 0o600 });
  }).then(() => true, () => false);
}

/**
 * Runs `action` while no other process exports `name` into `target`. The locks are always in the
 * target folder, so every writer meets there whatever its environment. Every writer takes the folder lock first, because
 * whether hard links work can differ between two writers of one folder. Inside it withFileLock is used where it can
 * be: it needs hard links, and where they are missing it can leave an empty lock behind that blocks for minutes. `file`
 * is any file in the target folder, to find out.
 */
async function withTargetLock(target: string, name: string, file: string, action: () => Promise<void>): Promise<void> {
  // A digest, because both locks add a suffix of their own, which a long file name leaves no room for.
  const path = join(target, `.${sha256(name).slice(0, 32)}`);
  const inner = `${path}.lock`;
  await withFolderLock(`${path}.claim`, async () => {
    // Nobody else is in the inner lock now. One that is there was left by an ended process, and withFileLock would wait
    // for seconds before it takes it over; if it cannot be moved, that is what happens.
    await removeInnerLock(inner);
    try {
      await (await hasHardLinks(file, `${path}.${randomBytes(6).toString("hex")}.tmp`) ? withFileLock(inner, action) : action());
    } finally {
      // withFileLock does not report a failed release.
      await removeInnerLock(inner);
    }
  });
}

async function hasHardLinks(file: string, probe: string): Promise<boolean> {
  try {
    await link(file, probe);
  } catch (error) {
    return !NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "");
  }
  await rm(probe, { force: true });
  return true;
}

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 30;
/** A lock is held for milliseconds, so its process is only looked up (a `ps` call on macOS) after so long without a change. */
const HOLDER_CHECK_MS = 1_000;

/**
 * A lock made without hard links, so that it works on every drive. Each process makes a folder with its record and
 * renames that folder to `lock`, which fails while a record is in there, because a folder only replaces an empty one.
 *
 * The record's name has the token of its owner. A lock is freed by moving or removing the record under that name, so
 * whoever comes late, or finds another folder at the path, cannot free the lock of somebody else. The empty folder that
 * is left holds nobody up.
 */
async function withFolderLock(lock: string, action: () => Promise<void>): Promise<void> {
  const token = randomBytes(12).toString("hex");
  const waiting = `${lock}.waiting.${token}`;
  const held: HeldLock = { lock, waiting, record: join(lock, recordName(token)), released: `${lock}.released.${token}` };
  const owner: LockOwner = {
    token, pid: process.pid, birthSignature: await processBirthSignature(process.pid), processes: await processSpace(), createdAt: new Date().toISOString(),
  };
  try {
    await mkdir(waiting, { mode: 0o700 });
    await writeFile(join(waiting, recordName(token)), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    await acquire(held, token);
    await thenRelease(async () => {
      await action();
      await removeLeftovers(lock);
    }, () => release(held));
  } finally {
    await rm(waiting, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function acquire(held: HeldLock, token: string): Promise<void> {
  const { lock, waiting } = held;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let seen: { token?: string; checkAt: number } = { checkAt: 0 };
  for (;;) {
    let failure: unknown;
    try {
      return await rename(waiting, lock);
    } catch (error) {
      // Which code says "not empty" differs per system, so every failure is tried again until the deadline.
      failure = error;
    }
    const holder = await readHolder(lock);
    // The drive moved the folder and still reported a failure.
    if (holder?.token === token) return;
    if (Date.now() >= deadline) {
      // That can also have happened while the lock could not be read.
      await moveAside(held).catch(() => { void releaseLate(held); });
      throw new Error(`Timed out waiting for another export into the same folder. If none is running, delete ${lock} and export again.`, { cause: failure });
    }
    if (!holder) {
      // Not every system lets a folder replace an empty one. This removes nothing else.
      await rmdir(lock).catch(() => undefined);
    } else if (holder.token !== seen.token) {
      seen = { token: holder.token, checkAt: Date.now() + HOLDER_CHECK_MS };
    } else if (Date.now() >= seen.checkAt) {
      seen.checkAt = Date.now() + HOLDER_CHECK_MS;
      if (await hasEnded(holder)) await rm(join(lock, recordName(holder.token)), { force: true }).catch(() => undefined);
    }
    await delay(LOCK_RETRY_MS);
  }
}

/** Removes what ended processes left beside `lock`. Never fails. */
async function removeLeftovers(lock: string): Promise<void> {
  const entries = await readdir(dirname(lock)).catch(() => []);
  for (const name of entries) {
    const path = join(dirname(lock), name);
    const waits = name.startsWith(`${basename(lock)}.waiting.`);
    if (!waits && !name.startsWith(`${basename(lock)}.released.`)) continue;
    const owner = await (waits ? readHolder(path) : readOwner(path));
    // Without a record its process may still be making the folder, or is done.
    if (!owner) continue;
    // One process that still runs is enough to stop, because the lock is held meanwhile; a later export removes the rest.
    if (!await hasEnded(owner)) return;
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface LockOwner {
  token: string;
  pid: number;
  birthSignature?: string;
  /** Where `pid` is the ID of this process; see processSpace. */
  processes?: string;
  createdAt: string;
}

const recordName = (token: string) => `owner.${token}.json`;

/** The owner that a lock folder records, if it can be read. */
async function readHolder(folder: string): Promise<LockOwner | undefined> {
  const record = (await readdir(folder).catch(() => [])).find((name) => /^owner\.[0-9a-f]{24}\.json$/.test(name));
  return record === undefined ? undefined : readOwner(join(folder, record));
}

async function readOwner(record: string): Promise<LockOwner | undefined> {
  try {
    const owner = JSON.parse(await readFile(record, "utf8")) as LockOwner | null;
    // The token becomes part of a file name.
    return owner && /^[0-9a-f]{24}$/.test(owner.token) && Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Names the set of processes that this one can look up by ID. A container has its own, also when it shares the target
 * folder with its host, and so has another computer. Undefined when it cannot be told.
 */
async function processSpace(): Promise<string | undefined> {
  try {
    switch (process.platform) {
      // The first namespace has the same number on every computer, and the boot ID tells those apart.
      case "linux": return `linux ${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()} ${await readlink("/proc/self/ns/pid")}`;
      // Not kern.uuid of sysctl, which names the build of the kernel and is the same on many computers.
      case "darwin": {
        const { stdout } = await promisify(execFile)("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
        const computer = /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1];
        return computer && `darwin ${computer}`;
      }
      case "win32": return `win32 ${hostname()}`;
      default: return undefined;
    }
  } catch {
    return undefined;
  }
}

/**
 * Only a process that is known to be gone has ended, as in withFileLock; one that cannot be checked keeps its lock. That
 * goes for every process of another process space: its ID says nothing here.
 */
async function hasEnded({ pid, birthSignature, processes, createdAt }: LockOwner): Promise<boolean> {
  if (!processes || processes !== await processSpace()) return false;
  const status = await processIdentityStatus(pid, birthSignature, createdAt).catch(() => "unverified");
  return status === "exited" || status === "identity-mismatch";
}

/** Runs `release` after `action` in any case, and reports the first error of the two. */
async function thenRelease(action: () => Promise<void>, release: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  await release();
}

const RELEASE_ATTEMPTS = 10;
const RELEASE_RETRY_MS = 100;
const LATE_RELEASE_RETRY_MS = 1_000;

interface HeldLock { lock: string; waiting: string; record: string; released: string }

/**
 * Frees the target. When that keeps failing, the export reports it, and this process goes on trying for as long as it
 * runs, so that the target is free again once the drive recovers or is back. After that the lock is one of an ended
 * process, which the next export removes.
 */
async function release(held: HeldLock): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await moveAside(held);
    } catch (error) {
      if (attempt === RELEASE_ATTEMPTS) {
        void releaseLate(held);
        throw error;
      }
      await delay(RELEASE_RETRY_MS);
    }
  }
}

async function releaseLate(held: HeldLock): Promise<void> {
  for (let released = false; !released;) {
    // Does not keep a finished command running.
    await delay(LATE_RELEASE_RETRY_MS, undefined, { ref: false });
    released = await moveAside(held).then(() => true, () => false);
  }
}

/**
 * Frees the lock of this export, and fails unless it did. A record that is not there is no proof of a release: the drive
 * may be gone and come back with it, and meanwhile another folder may be at its path.
 */
async function moveAside({ lock, waiting, record, released }: HeldLock): Promise<void> {
  const names = await readdir(dirname(lock));
  // Never got the lock.
  if (names.includes(basename(waiting))) return rm(waiting, { recursive: true, force: true });
  // An earlier try can have moved the record and still have failed, on a network drive for example.
  if (!names.includes(basename(released))) await rename(record, released);
  // Fails when the next holder is in already.
  await rmdir(lock).catch(() => undefined);
  await rm(released, { force: true }).catch(() => undefined);
}

/**
 * Only for the holder of the folder lock around `inner`. Never fails: most often there is nothing to remove, and what
 * cannot be removed now is removed by the next holder.
 */
async function removeInnerLock(inner: string): Promise<void> {
  const released = `${inner}.released.${randomBytes(6).toString("hex")}`;
  await rename(inner, released).then(() => rm(released, { recursive: true, force: true })).catch(() => undefined);
}
