import { dirname, join, relative } from "node:path";
import { AssetError, AssetStore, type AssetDiff, type AssetRecord, type DiffArea } from "@diffpanel/storage";
import { asset, staysInLibrary } from "../serve/web.js";

interface StoredComparison {
  before: AssetRecord;
  after: AssetRecord;
  diff: AssetDiff;
  mask: Buffer;
}

/** Reads the images of the local library and the stored diff of a pair, and never a file outside the library. */
export class LibraryImages {
  private constructor(private readonly store: AssetStore) {}

  /** Throws an `outside-library` AssetError for a library that links out of its folder. */
  static async open(home: string): Promise<LibraryImages> {
    return new LibraryImages(await AssetStore.open(home));
  }

  close(): void {
    this.store.close();
  }

  // The store names the file; it is read only when it really is inside the library's assets folder.
  private readonly read = async (path: string): Promise<Buffer> => {
    const bytes = await asset(this.store.home, "assets", relative(this.store.assetsPath, path));
    if (!bytes) throw notStored();
    return bytes;
  };

  async image(ref: string): Promise<{ record: AssetRecord; bytes: Buffer }> {
    const record = this.store.get(ref);
    if (!record) throw notStored();
    return { record, bytes: await this.read(this.store.pathOf(record.ref)) };
  }

  /** The stored diff and its changed areas for callers that need the comparison summary. */
  async compare(beforeRef: string, afterRef: string): Promise<StoredComparison & { areas: DiffArea[] }> {
    const compared = await this.readComparison(beforeRef, afterRef);
    const { mask } = compared;
    // The CLI also supports storage builds from before the comparison worker was added.
    const areas = await (this.store.findChangedAreas?.(mask) ?? this.store.changedAreas(mask));
    return { ...compared, areas };
  }

  /** The mask as a PNG, without scanning its pixels for changed areas. */
  async compareMask(beforeRef: string, afterRef: string): Promise<Buffer> {
    return (await this.readComparison(beforeRef, afterRef)).mask;
  }

  /** The stored diff of a pair, computed first when there is none yet, and its mask as a PNG. */
  private async readComparison(beforeRef: string, afterRef: string): Promise<StoredComparison> {
    // Both refs are checked before either answer. A diff row can outlive an image that `assets gc` removed while the
    // diff was computed.
    const [first, second] = [beforeRef, afterRef].map((ref) => this.store.get(ref));
    if (!first || !second) throw notStored();
    const { store } = this;
    // A new pair's mask is written in `tmp` and renamed into its folder. Both folders, and the mask's own path, have to be
    // inside the library before the store does that. The folder is checked by itself: a mask that links back inside
    // would otherwise hide a folder that leads out.
    const maskPath = store.maskPathOf(first.ref, second.ref);
    for (const path of [join(store.assetsPath, "tmp"), dirname(maskPath), maskPath]) {
      if (!await staysInLibrary(store.home, relative(store.assetsPath, path))) throw notStored();
    }
    const diff = await store.getDiff(first.ref, second.ref, this.read);
    return { before: first, after: second, diff, mask: await this.read(diff.maskPath) };
  }

  /** What the compare viewer reads of a comparison, with the boxes around its changed areas. */
  summary({ before, after, diff, areas }: Awaited<ReturnType<LibraryImages["compare"]>>) {
    const { beforeRef, afterRef, width, height, changedPixels, totalPixels, score } = diff;
    return {
      beforeRef,
      afterRef,
      beforeSize: { width: before.width, height: before.height },
      afterSize: { width: after.width, height: after.height },
      width,
      height,
      changedPixels,
      totalPixels,
      score,
      areas,
    };
  }
}

/** Whether an error says the library does not hold the image or its file. */
export function isNotStored(error: unknown): boolean {
  if (error instanceof AssetError) return error.code === "not-found" || error.code === "outside-library";
  // A record whose file is gone cannot be compared.
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

const notStored = () => new AssetError("not-found", "The library does not hold this image.");
