import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, lstat, rename, rm, stat, utimes } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { assertDiffpanelStorageOwner, defaultDiffpanelHome } from "../paths.js";
import { canonicalPath, requireInLibrary } from "./contained.js";
import { assertDiffable, changedAreas, type DiffArea } from "./diff.js";
import { compareImages, findChangedAreas, type ImageFile } from "./diff-thread.js";
import { AssetError } from "./errors.js";
import { ASSET_EXTENSIONS, MAX_ASSET_BYTES, inspectImage, tooLarge, type AssetType } from "./format.js";

const REF_PATTERN = /^sha256:([0-9a-f]{64})$/;
const STALE_TEMP_MS = 60 * 60 * 1000;
/** What the store creates or writes in `<home>`, SQLite's own files included. */
const LIBRARY_PATHS = [
  "assets", join("assets", "tmp"), join("assets", "sha256"), join("assets", "diffs"),
  "assets.sqlite", "assets.sqlite-wal", "assets.sqlite-shm",
];
const diffsInProgress = new Map<string, Promise<AssetDiff>>();

export interface AssetRecord {
  ref: string;
  type: AssetType;
  bytes: number;
  width: number;
  height: number;
  createdAt: string;
}

export interface AddAssetResult {
  asset: AssetRecord;
  /** False when the library already held these bytes. */
  created: boolean;
}

export interface AssetDiff {
  beforeRef: string;
  afterRef: string;
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  /** From 0 (same) to 1 (nothing in common). */
  score: number;
  /** Where the PNG mask of the changed pixels is stored. */
  maskPath: string;
  createdAt: string;
  /** True when a stored result was read instead of computed. */
  reused: boolean;
}

export interface AssetStoreHooks {
  /** Test seam: called with the temporary file after it is written and before it is renamed into place. */
  beforeRename?(temporaryPath: string): void | Promise<void>;
  /** Test seam: called in `remove` after the record is deleted and before its files are. */
  afterRecordRemoved?(ref: string): void | Promise<void>;
}

interface AssetRow {
  ref: string;
  type: AssetType;
  bytes: number;
  width: number;
  height: number;
  created_at: string;
}

interface DiffRow {
  before_ref: string;
  after_ref: string;
  width: number;
  height: number;
  changed_pixels: number;
  total_pixels: number;
  score: number;
  created_at: string;
}

/**
 * Content-addressed images in the local library: `<home>/assets/sha256/<2 hex>/<64 hex>.<ext>`, a row for each in
 * `<home>/assets.sqlite`, and a diff mask for each before/after pair beside them. The ref comes from the bytes, so adding
 * the same bytes again changes nothing, and a file is written to a temporary name and renamed, so nothing partial is
 * ever visible under a ref.
 */
export class AssetStore {
  readonly assetsPath: string;
  readonly databasePath: string;
  private constructor(readonly home: string, private readonly database: Database.Database, private readonly hooks: AssetStoreHooks) {
    this.assetsPath = join(home, "assets");
    this.databasePath = join(home, "assets.sqlite");
  }

  static async open(home = defaultDiffpanelHome(), hooks: AssetStoreHooks = {}): Promise<AssetStore> {
    home = assertDiffpanelStorageOwner(home);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const resolved = await canonicalPath(home);
    if (!resolved) throw new AssetError("outside-library", `The real path of ${home} is not valid UTF-8.`);
    // Checked before anything is created: a link that leads out would have the store change files elsewhere.
    for (const path of LIBRARY_PATHS) await requireInLibrary(resolved, join(resolved, path));
    await mkdir(join(resolved, "assets", "tmp"), { recursive: true, mode: 0o700 });
    const database = new Database(join(resolved, "assets.sqlite"));
    try {
      database.pragma("busy_timeout = 30000");
      database.pragma("journal_mode = WAL");
      database.exec(`
        CREATE TABLE IF NOT EXISTS assets (
          ref TEXT PRIMARY KEY NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('image/png', 'image/jpeg', 'image/webp')),
          bytes INTEGER NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS asset_diffs (
          before_ref TEXT NOT NULL,
          after_ref TEXT NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          changed_pixels INTEGER NOT NULL,
          total_pixels INTEGER NOT NULL,
          score REAL NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (before_ref, after_ref)
        );
      `);
      const store = new AssetStore(resolved, database, hooks);
      await store.removeStaleTemporaryFiles();
      return store;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  /** Stores an image from its bytes and returns its ref and record. */
  async addBytes(input: Uint8Array): Promise<AddAssetResult> {
    if (input.length > MAX_ASSET_BYTES) throw tooLarge(input.length);
    // A private copy, so a caller that reuses its buffer cannot change what is hashed, checked and written.
    const bytes = new Uint8Array(input);
    const info = inspectImage(bytes);
    const ref = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const path = this.pathFor(ref, info.type);
    // The image's own path too: its time is set through it below.
    await requireInLibrary(this.home, path);
    const existing = this.get(ref);
    if (existing && (await fileSize(path)) === bytes.length) {
      await markAdded(path);
      return { asset: existing, created: false };
    }

    if ((await fileSize(path)) !== bytes.length) await this.writeAtomically(path, bytes);
    // Also for a file another add just renamed into place: the row must not outlive its directory entry.
    await syncDirectories(path);

    const record: AssetRow = { ref, type: info.type, bytes: bytes.length, width: info.width, height: info.height, created_at: new Date().toISOString() };
    const inserted = this.database.prepare(
      "INSERT OR IGNORE INTO assets (ref, type, bytes, width, height, created_at) VALUES (@ref, @type, @bytes, @width, @height, @created_at)",
    ).run(record);
    const created = inserted.changes > 0;
    if (!created) await markAdded(path);
    return { asset: toRecord(this.requireRow(ref)), created };
  }

  /** Stores the image in a file. The size is read first so a file over the limit is never loaded. */
  async addFile(path: string): Promise<AddAssetResult> {
    // Checked before opening, so a named pipe or device never blocks the open.
    if (!(await stat(path)).isFile()) throw new AssetError("unsupported-type", "Only a regular image file can be added.");
    const handle = await open(path, "r");
    try {
      const size = (await handle.stat()).size;
      if (size > MAX_ASSET_BYTES) throw tooLarge(size);
      // Read to the end, but never more than one byte past the limit, in case the file grew since it was measured.
      const buffer = Buffer.alloc(MAX_ASSET_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_ASSET_BYTES) throw tooLarge(total);
      return await this.addBytes(buffer.subarray(0, total));
    } finally {
      await handle.close();
    }
  }

  get(ref: string): AssetRecord | null {
    parseRef(ref);
    const row = this.database.prepare("SELECT * FROM assets WHERE ref = ?").get(ref) as AssetRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Every stored image, oldest first. */
  list(): AssetRecord[] {
    return (this.database.prepare("SELECT * FROM assets ORDER BY created_at, ref").all() as AssetRow[]).map(toRecord);
  }

  /**
   * Removes an image: its record and its stored diffs first, then the files. A removal stopped between the two leaves
   * files with no record, which `removeUnrecordedFiles` deletes. Returns false when there was no such record.
   */
  async remove(ref: string): Promise<boolean> {
    const asset = this.get(ref);
    if (!asset) return false;
    const pairs = this.database.prepare("SELECT before_ref, after_ref FROM asset_diffs WHERE before_ref = @ref OR after_ref = @ref").all({ ref }) as
      Array<{ before_ref: string; after_ref: string }>;
    const files = [...pairs.map((pair) => this.maskPathFor(pair.before_ref, pair.after_ref)), this.pathFor(ref, asset.type)];
    // Checked before the records go, so a refusal leaves the image as it was.
    for (const file of files) await requireInLibrary(this.home, dirname(file));
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM asset_diffs WHERE before_ref = @ref OR after_ref = @ref").run({ ref });
      this.database.prepare("DELETE FROM assets WHERE ref = @ref").run({ ref });
    }).immediate();
    await this.hooks.afterRecordRemoved?.(ref);
    for (const file of files) await rm(file, { force: true });
    return true;
  }

  /**
   * When the image was last added: the later of its record's date and its file's modification time (adding the same
   * bytes again sets the file's time), or null when there is no record. A missing file counts as no time; any other
   * failure to read it is an error.
   */
  async lastAddedAt(ref: string): Promise<Date | null> {
    const asset = this.get(ref);
    if (!asset) return null;
    const info = await stat(this.pathFor(ref, asset.type)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return new Date(Math.max(Date.parse(asset.createdAt) || 0, info?.mtimeMs ?? 0));
  }

  /**
   * Deletes image and diff files that have no record and were last written before `before`, except those naming a ref in
   * `protectedRefs` (a diff mask with no record is only a stored result, so it is removed whatever it names). A file written since is left alone: an add or a diff may be about to record it. Only regular files
   * under the folder this store would put them in are considered; a link, or a name this store never gives a file, is
   * left alone. Returns the names of the files removed.
   */
  async removeUnrecordedFiles(before: Date, protectedRefs: ReadonlySet<string> = new Set()): Promise<string[]> {
    const removed: string[] = [];
    for (const kind of ["sha256", "diffs"] as const) {
      const root = join(this.assetsPath, kind);
      // A link in place of the folder is not followed.
      if (!(await lstat(root).catch(() => null))?.isDirectory()) continue;
      for (const bucket of await readEntries(root)) {
        if (!bucket.isDirectory()) continue;
        for (const entry of await readEntries(join(root, bucket.name))) {
          const refs = entry.isFile() ? namedRefs(kind, bucket.name, entry.name) : null;
          if (!refs || (kind === "sha256" && protectedRefs.has(refs[0]!)) || this.hasRecord(kind, refs)) continue;
          const path = join(root, bucket.name, entry.name);
          const info = await stat(path).catch(() => null);
          if (!info || info.mtimeMs >= before.getTime()) continue;
          await rm(path, { force: true });
          removed.push(`${kind}/${bucket.name}/${entry.name}`);
        }
      }
    }
    return removed;
  }

  private hasRecord(kind: "sha256" | "diffs", refs: string[]): boolean {
    return kind === "sha256" ? this.get(refs[0]!) !== null : this.findDiff(refs[0]!, refs[1]!) !== null;
  }

  /** The path of a stored image. */
  pathOf(ref: string): string {
    const asset = this.get(ref);
    if (!asset) throw new AssetError("not-found", `No stored image has the ref ${ref}.`);
    return this.pathFor(ref, asset.type);
  }

  /** The path a before/after pair's diff mask has, whether or not it has been computed. */
  maskPathOf(beforeRef: string, afterRef: string): string {
    return this.maskPathFor(beforeRef, afterRef);
  }

  /**
   * The diff mask and change score for a before/after pair. They are computed on the first call and stored; later
   * calls read the stored result. `readSource` reads each image when the diff has to be computed.
   */
  async getDiff(beforeRef: string, afterRef: string, readSource: (path: string) => Promise<Buffer> = readFile): Promise<AssetDiff> {
    parseRef(beforeRef);
    parseRef(afterRef);
    // Requests for the same pair in this process share one computation.
    const key = `${this.databasePath}\0${beforeRef}\0${afterRef}`;
    const running = diffsInProgress.get(key);
    if (running) return running;
    const started = this.getDiffOnce(beforeRef, afterRef, readSource).finally(() => diffsInProgress.delete(key));
    diffsInProgress.set(key, started);
    return started;
  }

  /** The boxes around the changed pixels of a stored diff mask, top to bottom, then left to right. */
  changedAreas(maskPng: Uint8Array): DiffArea[] {
    return changedAreas(maskPng);
  }

  /** The same boxes as `changedAreas`, found in a worker thread, so a large mask holds nothing else up. */
  findChangedAreas(maskPng: Uint8Array): Promise<DiffArea[]> {
    return findChangedAreas(maskPng);
  }

  private async getDiffOnce(beforeRef: string, afterRef: string, readSource: (path: string) => Promise<Buffer>): Promise<AssetDiff> {
    const stored = this.findDiff(beforeRef, afterRef);
    if (stored && (await fileSize(stored.maskPath)) !== null) return { ...stored, reused: true };

    const before = this.requireAsset(beforeRef);
    const after = this.requireAsset(afterRef);
    assertDiffable([before, after]);
    const read = async ({ ref, type }: AssetRecord): Promise<ImageFile> => ({ type, bytes: await readSource(this.pathFor(ref, type)) });
    const result = await compareImages(async () => ({ before: await read(before), after: await read(after) }));
    await this.writeAtomically(this.maskPathFor(beforeRef, afterRef), result.maskPng);
    this.database.prepare(
      `INSERT OR IGNORE INTO asset_diffs (before_ref, after_ref, width, height, changed_pixels, total_pixels, score, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(beforeRef, afterRef, result.width, result.height, result.changedPixels, result.totalPixels, result.score, new Date().toISOString());
    return { ...this.findDiff(beforeRef, afterRef)!, reused: false };
  }

  private findDiff(beforeRef: string, afterRef: string): Omit<AssetDiff, "reused"> | null {
    parseRef(beforeRef);
    parseRef(afterRef);
    const row = this.database.prepare("SELECT * FROM asset_diffs WHERE before_ref = ? AND after_ref = ?").get(beforeRef, afterRef) as DiffRow | undefined;
    if (!row) return null;
    return {
      beforeRef, afterRef, width: row.width, height: row.height, changedPixels: row.changed_pixels, totalPixels: row.total_pixels,
      score: row.score, maskPath: this.maskPathFor(beforeRef, afterRef), createdAt: row.created_at,
    };
  }

  private requireAsset(ref: string): AssetRecord {
    const asset = this.get(ref);
    if (!asset) throw new AssetError("not-found", `No stored image has the ref ${ref}.`);
    return asset;
  }

  private requireRow(ref: string): AssetRow {
    return this.database.prepare("SELECT * FROM assets WHERE ref = ?").get(ref) as AssetRow;
  }

  private pathFor(ref: string, type: AssetType): string {
    const hex = parseRef(ref);
    return join(this.assetsPath, "sha256", hex.slice(0, 2), `${hex}.${ASSET_EXTENSIONS[type]}`);
  }

  private maskPathFor(beforeRef: string, afterRef: string): string {
    const before = parseRef(beforeRef);
    return join(this.assetsPath, "diffs", before.slice(0, 2), `${before}-${parseRef(afterRef)}.png`);
  }

  /**
   * Writes to a temporary name inside the library, flushes it, then renames it to its final name. A reader sees the
   * whole file or no file. When another add of the same bytes finished first, its file stays.
   */
  private async writeAtomically(path: string, bytes: Uint8Array): Promise<void> {
    await requireInLibrary(this.home, dirname(path));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporaryPath = join(this.assetsPath, "tmp", `${randomUUID()}.partial`);
    try {
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.hooks.beforeRename?.(temporaryPath);
      try {
        await rename(temporaryPath, path);
      } catch (error) {
        if ((await fileSize(path)) !== bytes.length) throw error;
      }
      // The renamed entry must be on disk before a row names it.
      await syncDirectories(path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }

  private async removeStaleTemporaryFiles(): Promise<void> {
    const directory = join(this.assetsPath, "tmp");
    // A link in place of the folder is not followed: the files behind it are not the library's.
    if (!(await lstat(directory).catch(() => null))?.isDirectory()) return;
    for (const name of await readdir(directory)) {
      // Only the names this store stages under, so nothing else is removed if `assets` itself points somewhere else.
      if (!name.endsWith(".partial")) continue;
      const path = join(directory, name);
      const info = await stat(path).catch(() => null);
      if (info && Date.now() - info.mtimeMs > STALE_TEMP_MS) await rm(path, { force: true });
    }
  }
}

/** Flushes the folders above a file up to the assets folder, so folders created for it are on disk too. */
async function syncDirectories(path: string): Promise<void> {
  let directory = dirname(path);
  for (let level = 0; level < 3; level += 1) {
    await syncDirectory(directory);
    directory = dirname(directory);
  }
}

const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "EISDIR", "EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Some platforms cannot open or flush a directory; any other failure means the entry may not be on disk.
    if (!DIRECTORY_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function parseRef(ref: string): string {
  const match = REF_PATTERN.exec(ref);
  if (!match) throw new AssetError("invalid-ref", "Expected an image ref: sha256: and 64 lowercase hex digits.");
  return match[1]!;
}

/** Marks an image the library holds as added now. */
async function markAdded(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** The refs a file name stands for, when this store would give a file that name in that folder; otherwise null. */
function namedRefs(kind: "sha256" | "diffs", bucket: string, fileName: string): string[] | null {
  if (kind === "sha256") {
    const hex = /^([0-9a-f]{64})\.(?:png|jpg|webp)$/.exec(fileName)?.[1];
    return hex && hex.slice(0, 2) === bucket ? [`sha256:${hex}`] : null;
  }
  const match = /^([0-9a-f]{64})-([0-9a-f]{64})\.png$/.exec(fileName);
  return match && match[1]!.slice(0, 2) === bucket ? [`sha256:${match[1]}`, `sha256:${match[2]}`] : null;
}

async function readEntries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function toRecord(row: AssetRow): AssetRecord {
  return { ref: row.ref, type: row.type, bytes: row.bytes, width: row.width, height: row.height, createdAt: row.created_at };
}
