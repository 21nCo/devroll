import { access, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AssetError, AssetStore, defaultDiffpanelHome, type AddAssetResult, type AssetRecord, type AssetStoreHooks } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";

/** An image that no review names is removed once it is this old. */
export const GC_MIN_AGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AssetsDependencies {
  home?: string;
  now?: () => Date;
  /** Test seam: passed to the image store. */
  hooks?: AssetStoreHooks;
  /** The refs any review names. Reads the review library by default. */
  referencedRefs?: (home: string) => Promise<Set<string>>;
}

/** What a command prints, and whether it should exit non-zero. */
export interface AssetsOutput {
  stdout: string;
  stderr: string;
  failed: boolean;
}

export interface AddedFile {
  path: string;
  created: boolean;
  asset: AssetRecord;
}

export interface FailedFile {
  path: string;
  error: { code: string; message: string; limit?: { name: string; max: number; actual: number } };
}

/** What `gc` did, as `--json` prints it. */
export interface GcResult {
  /** The images removed, in the record shape `ls` prints. */
  removed: AssetRecord[];
  /** Files left by an earlier `gc` that stopped part way, removed now. */
  removedFiles: string[];
  kept: number;
}

/**
 * `diffpanel assets add <file...>`. Every file is tried; the ones that fail are named with the reason and the command
 * exits non-zero. Text output is each distinct ref once, in order. `--json` gives one entry per file, in the shape the store returns.
 */
export async function runAssetsAdd(files: string[], options: { json?: boolean }, dependencies: AssetsDependencies = {}): Promise<AssetsOutput> {
  const added: AddedFile[] = [];
  const failed: FailedFile[] = [];
  await withStore(dependencies, async (store) => {
    for (const file of files) {
      // Through the filesystem, so `link/../shot.png` names the file the system opens, not one next to the link's folder.
      // A path that cannot be resolved stays as written, so the store fails on it, and not on a different file.
      const path = await realpath(file).catch(() => file);
      try {
        const result: AddAssetResult = await store.addFile(path);
        added.push({ path, created: result.created, asset: result.asset });
      } catch (error) {
        failed.push({ path, error: describeFailure(error) });
      }
    }
  });
  const problems = failed.map(({ path, error }) => `diffpanel: ${path}: ${error.message}\n`).join("");
  if (options.json) {
    return { stdout: json({ added, failed }), stderr: "", failed: failed.length > 0 };
  }
  const refs = [...new Set(added.map(({ asset }) => asset.ref))];
  return { stdout: refs.map((ref) => `${ref}\n`).join(""), stderr: problems, failed: failed.length > 0 };
}

/** `diffpanel assets ls`: every stored image, oldest first. */
export async function runAssetsList(options: { json?: boolean }, dependencies: AssetsDependencies = {}): Promise<AssetsOutput> {
  const assets = await withStore(dependencies, async (store) => store.list());
  return { stdout: options.json ? json(assets) : assets.map((asset) => `${line(asset)}\n`).join(""), stderr: "", failed: false };
}

/** `diffpanel assets show <ref>`: one image's record. An unknown ref is an error. */
export async function runAssetsShow(ref: string, options: { json?: boolean }, dependencies: AssetsDependencies = {}): Promise<AssetsOutput> {
  const { asset, path } = await withStore(dependencies, async (store) => {
    const found = store.get(ref);
    if (!found) throw new AssetError("not-found", `No stored image has the ref ${ref}.`);
    return { asset: found, path: store.pathOf(ref) };
  });
  const text = [`ref: ${asset.ref}`, `type: ${asset.type}`, `bytes: ${asset.bytes}`, `size: ${asset.width}x${asset.height}`, `createdAt: ${asset.createdAt}`, `path: ${path}`];
  return { stdout: options.json ? json(asset) : `${text.join("\n")}\n`, stderr: "", failed: false };
}

/**
 * `diffpanel assets gc`: removes the images that no review names and that are more than 7 days old, and keeps every
 * other image. An image's record is removed before its files, so a `gc` that stops in between leaves files with no
 * record, and the next `gc` removes those once they are as old.
 */
export async function runAssetsGc(options: { json?: boolean }, dependencies: AssetsDependencies = {}): Promise<AssetsOutput> {
  const now = (dependencies.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - GC_MIN_AGE_DAYS * DAY_MS);
  const result = await withStore(dependencies, async (store): Promise<GcResult> => {
    // Read first, from the folder the image store resolved: if the reviews cannot be read, nothing is removed.
    const referenced = await (dependencies.referencedRefs ?? readReferencedRefs)(store.home);
    const removed: AssetRecord[] = [];
    let kept = 0;
    for (const asset of store.list()) {
      const added = referenced.has(asset.ref) ? null : await store.lastAddedAt(asset.ref);
      // No record any more: another gc removed it.
      if (!referenced.has(asset.ref) && !added) continue;
      if (!added || !(added.getTime() < cutoff.getTime())) {
        kept += 1;
      } else if (await store.remove(asset.ref)) {
        removed.push(asset);
      }
    }
    return { removed, removedFiles: await store.removeUnrecordedFiles(cutoff, referenced), kept };
  });
  const text = `Removed ${result.removed.length} images and ${result.removedFiles.length} leftover files; kept ${result.kept}.\n`;
  return { stdout: options.json ? json(result) : text, stderr: "", failed: false };
}

async function withStore<T>(dependencies: AssetsDependencies, use: (store: AssetStore) => Promise<T>): Promise<T> {
  const store = await AssetStore.open(dependencies.home ?? defaultDiffpanelHome(), dependencies.hooks);
  try {
    return await use(store);
  } finally {
    store.close();
  }
}

/**
 * The refs that reviews name: those in the review library (every revision of every review) and those in the review
 * files that `diffpanel publish` writes for prepared runs. None when there are none (nothing is made here). A file
 * that cannot be read is an error, so nothing is removed on a guess.
 */
async function readReferencedRefs(home: string): Promise<Set<string>> {
  const refs = new Set<string>();
  if (await exists(join(home, "reviews.sqlite"))) {
    const library = await ReviewStore.open(home);
    try {
      for (const ref of library.referencedImageRefs()) refs.add(ref);
    } finally {
      await library.close();
    }
  }
  const runs = join(home, "runs");
  for (const run of await listFolder(runs)) {
    const path = join(runs, run, "review.json");
    const bytes = await readFile(path).catch(ignoreMissing);
    if (bytes === undefined) continue;
    // A damaged file may hide the refs it held: stop rather than remove images on a guess.
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      JSON.parse(text);
    } catch {
      throw new Error(`${path} is not valid JSON, so the images it names are unknown. No image was removed.`);
    }
    for (const match of text.matchAll(/sha256:[0-9a-f]{64}/g)) refs.add(match[0]);
  }
  return refs;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function listFolder(path: string): Promise<string[]> {
  return readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
}

/** The `error` of a refused file, as `assets add --json` prints it. */
export function describeFailure(error: unknown): FailedFile["error"] {
  if (error instanceof AssetError) return { code: error.code, message: error.message, ...(error.limit && { limit: error.limit }) };
  const code = (error as NodeJS.ErrnoException).code;
  return { code: typeof code === "string" ? code : "error", message: error instanceof Error ? error.message : String(error) };
}

function line(asset: AssetRecord): string {
  return [asset.ref, asset.type, `${asset.width}x${asset.height}`, `${asset.bytes} bytes`, asset.createdAt].join("\t");
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
