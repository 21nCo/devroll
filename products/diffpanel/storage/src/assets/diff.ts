import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { AssetError } from "./errors.js";
import { readPngParts, type AssetType } from "./format.js";

const require = createRequire(import.meta.url);

/** The largest canvas, in pixels, a diff mask is computed for. Larger pairs are kept but not diffed. */
export const MAX_DIFF_PIXELS = 25_000_000;
/** The largest difference in one colour or alpha channel, out of 255, that still counts as the same pixel. */
export const DIFF_TOLERANCE = 8;

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel. */
  data: Uint8Array;
}

export interface DiffResult {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  /** Changed pixels over all pixels of the canvas, from 0 (same) to 1 (nothing in common). */
  score: number;
  /** A PNG the size of the canvas: changed pixels opaque magenta, the rest transparent. */
  maskPng: Buffer;
}

export function decodeImage(type: AssetType, bytes: Uint8Array): DecodedImage {
  try {
    if (type === "image/png") {
      const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      assertPngInflatesToItsSize(view);
      const png = PNG.sync.read(view.subarray(0, readPngParts(view).end));
      return { width: png.width, height: png.height, data: png.data };
    }
    if (type === "image/jpeg") {
      const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_DIFF_PIXELS / 1_000_000, maxMemoryUsageInMB: 1024 });
      return { width: image.width, height: image.height, data: image.data };
    }
    const { decode } = require("@cwasm/webp") as { decode(source: Uint8Array): DecodedImage };
    const image = decode(bytes);
    return { width: image.width, height: image.height, data: image.data };
  } catch (error) {
    if (error instanceof AssetError) throw error;
    throw new AssetError("corrupt-image", `The image could not be decoded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

/**
 * The decoder inflates a PNG without a bound, so a small file could grow without limit. Inflating the data here first,
 * stopped at the size the header promises, keeps that from happening, and also finds data that is cut short.
 */
function assertPngInflatesToItsSize(view: Buffer): void {
  const { width, height, bitDepth, colorType, interlaced, data } = readPngParts(view);
  const bitsPerPixel = bitDepth * ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] ?? 4);
  const rowBytes = (columns: number) => 1 + Math.ceil((columns * bitsPerPixel) / 8);
  let expected = 0;
  if (interlaced) {
    for (const [x, y, stepX, stepY] of ADAM7) {
      const columns = Math.ceil((width - x) / stepX);
      const rows = Math.ceil((height - y) / stepY);
      if (columns > 0 && rows > 0) expected += rows * rowBytes(columns);
    }
  } else expected = height * rowBytes(width);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(data), { maxOutputLength: expected });
  } catch (error) {
    throw new AssetError("corrupt-image", `The PNG data does not match its header: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (inflated.length !== expected) throw new AssetError("corrupt-image", "The PNG data is shorter than its header says.");
}

/** The pixel limit for a pair, from the size in their headers, so it is checked before anything is decoded. */
export function assertDiffable(sizes: Array<{ width: number; height: number }>): void {
  const pixels = Math.max(...sizes.map((size) => size.width)) * Math.max(...sizes.map((size) => size.height));
  if (pixels > MAX_DIFF_PIXELS) {
    throw new AssetError("diff-too-large", `The pair covers ${pixels} px; a diff mask is kept up to ${MAX_DIFF_PIXELS} px.`, {
      name: "maxDiffPixels", max: MAX_DIFF_PIXELS, actual: pixels,
    });
  }
}

/**
 * Compares two images on one canvas as wide and as high as the larger of them. A pixel that only one image covers
 * counts as changed.
 */
export function diffImages(before: DecodedImage, after: DecodedImage): DiffResult {
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const mask = Buffer.alloc(width * height * 4);
  let changedPixels = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inBefore = x < before.width && y < before.height;
      const inAfter = x < after.width && y < after.height;
      let changed = inBefore !== inAfter;
      if (!changed && inBefore) {
        const a = (y * before.width + x) * 4;
        const b = (y * after.width + x) * 4;
        // The colour under a pixel that is see-through in both images is never seen, and encoders rewrite it.
        const first = before.data[a + 3]! <= DIFF_TOLERANCE && after.data[b + 3]! <= DIFF_TOLERANCE ? 4 : 0;
        for (let channel = first; channel < 4; channel += 1) {
          if (Math.abs(before.data[a + channel]! - after.data[b + channel]!) > DIFF_TOLERANCE) { changed = true; break; }
        }
      }
      if (changed) {
        const at = (y * width + x) * 4;
        mask[at] = 255;
        mask[at + 2] = 128;
        mask[at + 3] = 255;
        changedPixels += 1;
      }
    }
  }
  const png = new PNG({ width, height });
  png.data = mask;
  const totalPixels = width * height;
  return { width, height, changedPixels, totalPixels, score: changedPixels / totalPixels, maskPng: PNG.sync.write(png) };
}
