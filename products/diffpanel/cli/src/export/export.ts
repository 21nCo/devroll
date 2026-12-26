import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { withFileLock } from "@devfn/ports";
import { processBirthSignature, processIdentityStatus } from "@devfn/processes";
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
    await withTargetLock(target, built.files.html, html!.temporary, async () => {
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

/** What `link` fails with on a drive without hard links (exFAT, for example); Windows says EISDIR. */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EISDIR"]);

/**
 * Runs `action` while no other process on this computer exports `name` into `target`. The locks are always in the
 * target folder, so every writer meets there whatever its environment. Every writer takes the folder lock first, because
 * whether hard links work can differ between two writers of one folder. Inside it withFileLock is used where it can
 * be: it needs hard links, and where they are missing it can leave an empty lock behind that blocks for minutes. `file`
 * is any file in the target folder, to find out.
 */
async function withTargetLock(target: string, name: string, file: string, action: () => Promise<void>): Promise<void> {
  // A digest, because both locks add a suffix of their own, which a long file name leaves no room for.
  const path = join(target, `.${sha256(name).slice(0, 32)}`);
  const inner = `${path}.lock`;
  await withFolderLock(`${path}.claim`, inner, async () => {
    // Nobody else is in the inner lock now. One that is there was left by an ended process, and withFileLock would wait
    // for seconds before it takes it over; if it cannot be moved, that is what happens.
    await removeInnerLock(inner).catch(() => undefined);
    await (await hasHardLinks(file, `${path}.${randomBytes(6).toString("hex")}.tmp`) ? withFileLock(inner, action) : action());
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
 * A lock made with renames only, so that it works on every drive. Each process makes a folder that records it and renames
 * that folder to `lock`, which fails while the lock is there, because a folder never replaces one that is not empty.
 *
 * The lock of an ended process is renamed to a name made from its own token. That folder stays while anybody else
 * waits: a waiter that judged the same ended lock, and comes late, then fails on it and cannot move the lock of the next
 * holder. Whoever judges a lock already has its own waiting folder, so without other waiting folders it can go.
 *
 * `inner` is a lock that `action` may take, and that is released together with this one.
 */
async function withFolderLock(lock: string, inner: string, action: () => Promise<void>): Promise<void> {
  const token = randomBytes(12).toString("hex");
  const owner = JSON.stringify({
    token, pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: new Date().toISOString(),
  });
  const waiting = `${lock}.waiting.${token}`;
  try {
    await mkdir(waiting, { mode: 0o700 });
    await writeFile(join(waiting, "owner.json"), owner, { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let seen: { token?: string; checkAt: number } = { checkAt: 0 };
    for (;;) {
      try {
        await rename(waiting, lock);
        break;
      } catch (error) {
        // Which code says "not empty" differs per system, so every failure is tried again until the deadline.
        if (Date.now() >= deadline) throw new Error("Timed out waiting for another export into the same folder.", { cause: error });
      }
      const holder = parseOwner(await readOwner(lock).catch(() => undefined));
      if (holder?.token !== seen.token) {
        seen = { token: holder?.token, checkAt: Date.now() + HOLDER_CHECK_MS };
      } else if (holder && Date.now() >= seen.checkAt) {
        seen.checkAt = Date.now() + HOLDER_CHECK_MS;
        if (await hasEnded(holder)) await rename(lock, `${lock}.ended.${holder.token}`).catch(() => undefined);
      }
      await delay(LOCK_RETRY_MS);
    }
    await thenRelease(async () => {
      await action();
      await removeEndedLocks(lock);
    }, () => release({ lock, inner, owner, released: `${lock}.released.${token}` }));
  } finally {
    await rm(waiting, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes what ended processes left of `lock`, except what a process that still waits may need. Never fails. */
async function removeEndedLocks(lock: string): Promise<void> {
  const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  const entries = await readdir(dirname(lock)).catch(() => []);
  const named = (kind: string) => entries.filter((name) => name.startsWith(`${basename(lock)}.${kind}.`)).map((name) => join(dirname(lock), name));
  let othersWait = false;
  for (const path of named("waiting")) {
    const record = await readOwner(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined);
    // Without a record its process has not looked at any lock yet, or is done; it may still be making the folder.
    if (record === null) continue;
    const owner = parseOwner(record);
    // One is enough to know, and the lock is held meanwhile; the last one to wait removes the rest.
    othersWait = !owner || !await hasEnded(owner);
    if (othersWait) break;
    await remove(path);
  }
  await Promise.all([...named("released"), ...(othersWait ? [] : named("ended"))].map(remove));
}

interface LockOwner { token: string; pid: number; birthSignature?: string; createdAt: string }

const readOwner = (lock: string) => readFile(join(lock, "owner.json"), "utf8");

function parseOwner(text: string | undefined): LockOwner | undefined {
  try {
    const owner = JSON.parse(text ?? "null") as LockOwner | null;
    // The token becomes part of a file name.
    return owner && /^[0-9a-f]{24}$/.test(owner.token) && Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
}

/** Only a process that is known to be gone has ended, as in withFileLock; one that cannot be checked keeps its lock. */
async function hasEnded({ pid, birthSignature, createdAt }: LockOwner): Promise<boolean> {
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

interface HeldLock { lock: string; inner: string; owner: string; released: string }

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
 * Moves both locks aside, and fails unless it did. A lock that is not there is no proof of a release: the drive may be
 * gone and come back with it, and meanwhile another folder may be at its path. Nobody else takes the lock of a process
 * that is alive, so a lock that records somebody else is left alone.
 */
async function moveAside({ lock, inner, owner, released }: HeldLock): Promise<void> {
  const names = await readdir(dirname(lock));
  // An earlier try can have moved the lock and still have failed, on a network drive for example.
  if (!names.includes(basename(released))) {
    if (await readOwner(lock) !== owner) throw new Error("The lock of this export is not in its folder any more.");
    // withFileLock does not report a failed release. Its lock is only taken under this one, so nobody else holds it.
    if (names.includes(basename(inner))) await removeInnerLock(inner);
    await rename(lock, released);
  }
  await rm(released, { recursive: true, force: true }).catch(() => undefined);
}

/** Only for the holder of the folder lock around `inner`. */
async function removeInnerLock(inner: string): Promise<void> {
  const released = `${inner}.released.${randomBytes(6).toString("hex")}`;
  await rename(inner, released);
  await rm(released, { recursive: true, force: true }).catch(() => undefined);
}
