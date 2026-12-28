import createEncoder from "@jsquash/webp/codec/enc/webp_enc.js";
import wasm from "@jsquash/webp/codec/enc/webp_enc.wasm?url&inline";
import { defaultOptions } from "@jsquash/webp/meta.js";
import { initEmscriptenModule } from "@jsquash/webp/utils.js";

/** Pixels as a decoder gives them: RGBA, 8 bits per channel. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8Array;
  /** The ICC profile the pixels are in, for RGB data. Without one, they are sRGB. */
  profile?: Uint8Array;
}

/** The widest an exported image is, in pixels. A narrower one keeps its size. */
export const MAX_WIDTH = 1600;
const QUALITY = 80;

let encoder: ReturnType<typeof load> | undefined;
/** The encoder is WebAssembly carried in this module, so it needs no file beside it. */
const load = async () =>
  initEmscriptenModule(createEncoder, await WebAssembly.compile(Buffer.from(wasm.slice(wasm.indexOf(",") + 1), "base64")));

/** The image as a WebP data URI, no wider than `MAX_WIDTH`, in the colour profile it came with. */
export async function webpUri(pixels: Pixels): Promise<string> {
  const { data, width, height } = shrink(pixels);
  const bytes = (await (encoder ??= load())).encode(data as Uint8Array<ArrayBuffer>, width, height, { ...defaultOptions, quality: QUALITY });
  if (!bytes) throw new Error(`An image of ${width} x ${height} px could not be encoded as WebP.`);
  return dataUri("image/webp", pixels.profile ? withProfile(bytes, pixels.profile, width, height) : bytes);
}

const PROFILE_FLAG = 0x20;

/** Puts an ICC profile in a WebP file. The profile follows an extended header, which a plain file gets here. */
export function withProfile(webp: Uint8Array, profile: Uint8Array, width: number, height: number): Uint8Array {
  const file = Buffer.from(webp.buffer, webp.byteOffset, webp.byteLength);
  const extended = file.toString("latin1", 12, 16) === "VP8X";
  const header = Buffer.alloc(10);
  if (extended) file.copy(header, 0, 20, 30);
  else {
    header.writeUIntLE(width - 1, 4, 3);
    header.writeUIntLE(height - 1, 7, 3);
  }
  header[0]! |= PROFILE_FLAG;
  const body = Buffer.concat([Buffer.from("WEBP"), chunk("VP8X", header), chunk("ICCP", profile), file.subarray(extended ? 30 : 12)]);
  return chunk("RIFF", body);
}

/** One RIFF chunk: its name, its length, and its data filled up to an even length. */
function chunk(name: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8, name, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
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
