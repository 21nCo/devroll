import createEncoder from "@jsquash/webp/codec/enc/webp_enc.js";
import wasm from "@jsquash/webp/codec/enc/webp_enc.wasm?url&inline";
import { defaultOptions } from "@jsquash/webp/meta.js";
import { initEmscriptenModule } from "@jsquash/webp/utils.js";

/** Pixels as a decoder gives them: RGBA, 8 bits per channel. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8Array;
}

/** The widest an exported image is, in pixels. A narrower one keeps its size. */
export const MAX_WIDTH = 1600;
const QUALITY = 80;

let encoder: ReturnType<typeof load> | undefined;
/** The encoder is WebAssembly carried in this module, so it needs no file beside it. */
const load = async () =>
  initEmscriptenModule(createEncoder, await WebAssembly.compile(Buffer.from(wasm.slice(wasm.indexOf(",") + 1), "base64")));

/** The image as a WebP data URI, no wider than `MAX_WIDTH`. */
export async function webpUri(pixels: Pixels): Promise<string> {
  const { data, width, height } = shrink(pixels);
  const bytes = (await (encoder ??= load())).encode(data as Uint8Array<ArrayBuffer>, width, height, { ...defaultOptions, quality: QUALITY });
  if (!bytes) throw new Error(`An image of ${width} x ${height} px could not be encoded as WebP.`);
  return dataUri("image/webp", bytes);
}

export const dataUri = (type: string, bytes: Uint8Array): string =>
  `data:${type};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")}`;

/**
 * Scales an image down to `MAX_WIDTH`. Each new pixel is the average of the area it covers, so thin lines and small
 * text fade evenly instead of dropping out. Colours count by their opacity: a see-through pixel adds none.
 */
export function shrink(image: Pixels): Pixels {
  if (image.width <= MAX_WIDTH) return image;
  const width = MAX_WIDTH;
  const height = Math.max(1, Math.round((image.height * width) / image.width));
  const columns = spans(image.width, width);
  const rows = spans(image.height, height);
  const data = new Uint8Array(width * height * 4);
  const sums = new Float64Array(width * 4);
  rows.forEach((row, y) => {
    sums.fill(0);
    for (const { at: sourceY, weight: rowWeight } of row) {
      columns.forEach((column, x) => {
        for (const { at: sourceX, weight } of column) {
          const from = (sourceY * image.width + sourceX) * 4;
          const alpha = image.data[from + 3]! * weight * rowWeight;
          sums[x * 4]! += image.data[from]! * alpha;
          sums[x * 4 + 1]! += image.data[from + 1]! * alpha;
          sums[x * 4 + 2]! += image.data[from + 2]! * alpha;
          sums[x * 4 + 3]! += alpha;
        }
      });
    }
    for (let x = 0; x < width; x += 1) {
      const alpha = sums[x * 4 + 3]!;
      const to = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) data[to + channel] = alpha === 0 ? 0 : Math.round(sums[x * 4 + channel]! / alpha);
      data[to + 3] = Math.round(alpha);
    }
  });
  return { width, height, data };
}

/** For each of `to` new pixels, the old ones it covers and the share of it each makes up. */
function spans(from: number, to: number): { at: number; weight: number }[][] {
  const scale = from / to;
  return Array.from({ length: to }, (_, index) => {
    const start = index * scale;
    const end = Math.min(from, start + scale);
    const covered = [];
    for (let at = Math.floor(start); at < end; at += 1) {
      covered.push({ at, weight: (Math.min(end, at + 1) - Math.max(start, at)) / (end - start) });
    }
    return covered;
  });
}
