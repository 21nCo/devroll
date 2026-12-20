import { createRequire } from "node:module";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { AssetError } from "./errors.js";
import type { AssetType } from "./format.js";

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
      const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      return { width: png.width, height: png.height, data: png.data };
    }
    if (type === "image/jpeg") {
      const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 100, maxMemoryUsageInMB: 1024 });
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
        for (let channel = 0; channel < 4; channel += 1) {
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
