import webp from "@cwasm/webp";
import { assertDiffable, changedAreas, decodeImage, diffImages, type DiffArea } from "../../storage/src/assets/diff.js";
import { inspectImage } from "../../storage/src/assets/format.js";
import { readLibraryFile } from "./library-file.js";

/** What the image library stores and serves for a before/after pair, with its mask. */
export interface ScreenshotDiff {
  beforeSize: { width: number; height: number };
  afterSize: { width: number; height: number };
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  areas: DiffArea[];
  /** The mask as a PNG. */
  mask: ArrayBuffer;
}

/** Compares two stored images with the library's own decoders and rules, so the editor and the web viewer agree. */
export function compareFiles(beforePath: string, afterPath: string): ScreenshotDiff {
  const [before, after] = [beforePath, afterPath].map((path) => {
    const bytes = readLibraryFile(path);
    return { ...inspectImage(bytes), bytes };
  }) as [StoredImage, StoredImage];
  assertDiffable([before, after]);
  const { width, height, changedPixels, totalPixels, maskPng } = diffImages(decode(before), decode(after));
  return {
    beforeSize: { width: before.width, height: before.height },
    afterSize: { width: after.width, height: after.height },
    width, height, changedPixels, totalPixels,
    areas: changedAreas(maskPng),
    mask: new Uint8Array(maskPng).buffer,
  };
}

type StoredImage = ReturnType<typeof inspectImage> & { bytes: Buffer };

/** The library finds its WebP codec in `node_modules`, which the extension does not ship, so the bundled one is used. */
function decode({ type, bytes }: StoredImage): ReturnType<typeof decodeImage> {
  if (type !== "image/webp") return decodeImage(type, bytes);
  const { width, height, data } = webp.decode(bytes);
  return { width, height, data: new Uint8Array(data.buffer) };
}
