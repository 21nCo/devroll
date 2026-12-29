import { crc32, inflateSync } from "node:zlib";
import { AssetError } from "./errors.js";

export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_ASSET_SIDE = 8000;

export const ASSET_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const ASSET_EXTENSIONS: Record<AssetType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export interface ImageInfo {
  type: AssetType;
  width: number;
  height: number;
}

/** The bit depths each PNG colour type allows. */
const PNG_BIT_DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Names the type of an image from its bytes, reads its size from the headers without decoding the pixels, and
 * rejects what the library does not keep: other types, SVG, animated images, a file over the byte limit and an image
 * over the size limit. The size is checked before any decoder sees the file.
 */
export function inspectImage(bytes: Uint8Array): ImageInfo {
  if (bytes.length > MAX_ASSET_BYTES) throw tooLarge(bytes.length);
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let info: Omit<ImageInfo, "type"> & { type?: AssetType };
  if (startsWith(view, PNG_MAGIC)) info = { type: "image/png", ...sizeOf(readPngParts(view)) };
  else if (startsWith(view, [0xff, 0xd8, 0xff])) info = { type: "image/jpeg", ...sizeOf(readJpeg(view)) };
  else if (view.length >= 12 && view.toString("latin1", 0, 4) === "RIFF" && view.toString("latin1", 8, 12) === "WEBP") {
    info = { type: "image/webp", ...sizeOf(readWebp(view)) };
  } else if (looksLikeSvg(view)) {
    throw new AssetError("svg", "SVG is not kept in the library; use a PNG, JPEG or WebP.");
  } else {
    throw new AssetError("unsupported-type", "Only PNG, JPEG and WebP images are kept in the library.");
  }
  const { width, height } = info;
  for (const side of [width, height]) {
    if (side > MAX_ASSET_SIDE) {
      throw new AssetError("dimensions", `The image is ${width} x ${height} px; the limit is ${MAX_ASSET_SIDE} px per side.`, {
        name: "maxSide", max: MAX_ASSET_SIDE, actual: side,
      });
    }
  }
  return info as ImageInfo;
}

/** What an image file says beside its pixels. */
export interface ImageMetadata {
  /** Whether the file stores shades of grey and no colours. */
  gray: boolean;
  /** The EXIF data, from its byte order on. */
  exif?: Buffer;
  /** The ICC profile, unpacked. One that is damaged or above the byte limit of a file is left out. */
  profile?: Buffer;
}

/** Reads what decoded pixels leave out of an image. The type is the one `inspectImage` found. */
export function readImageMetadata(type: AssetType, bytes: Uint8Array): ImageMetadata {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "image/png") {
    const { colorType, exif, packedProfile } = readPngParts(view);
    return { gray: colorType === 0 || colorType === 4, exif, profile: packedProfile && unpackPngProfile(packedProfile) };
  }
  if (type === "image/jpeg") {
    const { components, exif, profileParts } = readJpeg(view);
    return { gray: components === 1, exif, profile: joinJpegProfile(profileParts) };
  }
  return { gray: false, profile: readWebp(view).profile };
}

function unpackPngProfile(data: Buffer): Buffer | undefined {
  try {
    // The profile's name, a zero byte and the compression method, then the compressed profile.
    return inflateSync(data.subarray(data.indexOf(0) + 2), { maxOutputLength: MAX_ASSET_BYTES });
  } catch {
    return undefined;
  }
}

/** A profile over 64 KB is in several segments, each with its number and how many there are. */
function joinJpegProfile(parts: Buffer[]): Buffer | undefined {
  const sorted = [...parts].sort((a, b) => a[0]! - b[0]!);
  if (!sorted.length || !sorted.every((part, index) => part[0] === index + 1 && part[1] === sorted.length)) return undefined;
  return Buffer.concat(sorted.map((part) => part.subarray(2)));
}

export function tooLarge(actual: number): AssetError {
  return new AssetError("too-large", `The file is ${actual} bytes; the limit is ${MAX_ASSET_BYTES} bytes.`, {
    name: "maxBytes", max: MAX_ASSET_BYTES, actual,
  });
}

const sizeOf = ({ width, height }: { width: number; height: number }) => ({ width, height });

function startsWith(view: Buffer, magic: number[]): boolean {
  return view.length >= magic.length && magic.every((byte, index) => view[index] === byte);
}

function looksLikeSvg(view: Buffer): boolean {
  let text: string;
  if (view[0] === 0xff && view[1] === 0xfe) text = view.toString("utf16le", 2, 4098);
  else if (view[0] === 0xfe && view[1] === 0xff) {
    const window = view.subarray(2, 4098);
    text = Buffer.from(window.subarray(0, window.length - (window.length % 2))).swap16().toString("utf16le");
  }
  else text = view.toString("utf8", 0, 2048).replace(/^\uFEFF/, "");
  const head = text.trimStart().toLowerCase();
  return head.startsWith("<svg") || ((head.startsWith("<?xml") || head.startsWith("<!doctype svg") || head.startsWith("<!--")) && head.includes("<svg"));
}

function corrupt(kind: string, detail: string): AssetError {
  return new AssetError("corrupt-image", `The ${kind} file is damaged: ${detail}.`);
}

function requireSize(kind: string, width: number, height: number): { width: number; height: number } {
  if (width < 1 || height < 1) throw corrupt(kind, "the image has no pixels");
  return { width, height };
}

export interface PngParts {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlaced: boolean;
  /** The compressed pixel data, one piece for each IDAT chunk. */
  data: Buffer[];
  /** The EXIF data and the packed ICC profile, when they are in front of the pixel data. */
  exif?: Buffer;
  packedProfile?: Buffer;
  /** Where the datastream ends, after the IEND chunk. */
  end: number;
}

/** Walks the chunks of a PNG, checking each one's checksum, and reads its header and where its data and end are. */
export function readPngParts(view: Buffer): PngParts {
  let offset = PNG_MAGIC.length;
  let header: Omit<PngParts, "data" | "end"> | null = null;
  const data: Buffer[] = [];
  const beside: Pick<PngParts, "exif" | "packedProfile"> = {};
  let sawPalette = false;
  while (offset + 12 <= view.length) {
    const length = view.readUInt32BE(offset);
    const name = view.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > view.length) throw corrupt("PNG", `the ${name} chunk runs past the end of the file`);
    if (crc32(view.subarray(offset + 4, offset + 8 + length)) !== view.readUInt32BE(end - 4)) {
      throw corrupt("PNG", `the ${name} chunk fails its checksum`);
    }
    if (header === null) {
      if (name !== "IHDR" || length !== 13) throw corrupt("PNG", "the header chunk is missing");
      const { width, height } = requireSize("PNG", view.readUInt32BE(offset + 8), view.readUInt32BE(offset + 12));
      const bitDepth = view[offset + 16]!;
      const colorType = view[offset + 17]!;
      if (!PNG_BIT_DEPTHS[colorType]?.includes(bitDepth)) throw corrupt("PNG", "the colour type and bit depth are not a valid pair");
      header = { width, height, bitDepth, colorType, interlaced: view[offset + 20] === 1 };
    } else if (name === "IHDR") {
      throw corrupt("PNG", "it has a second header chunk");
    } else if (name === "PLTE") {
      // The decoder adds the entries of every palette chunk, so only one is allowed.
      if (sawPalette || length > 768 || length % 3 !== 0) throw corrupt("PNG", "the palette is not one chunk of 1 to 256 colours");
      sawPalette = true;
    } else if (name === "acTL" && data.length === 0) {
      throw new AssetError("animated", "Animated images are not kept in the library; use a still PNG.");
    } else if ((name === "eXIf" || name === "iCCP") && data.length === 0) {
      beside[name === "eXIf" ? "exif" : "packedProfile"] ??= view.subarray(offset + 8, offset + 8 + length);
    } else if (name === "IDAT") {
      data.push(view.subarray(offset + 8, offset + 8 + length));
    } else if (name === "IEND") {
      if (data.length === 0) throw corrupt("PNG", "it has no image data");
      return { ...header, ...beside, data, end };
    }
    offset = end;
  }
  throw corrupt("PNG", "it ends before its last chunk");
}

interface JpegParts {
  width: number;
  height: number;
  components: number;
  /** The EXIF data and the pieces of the ICC profile, when they are in front of the first scan. */
  exif?: Buffer;
  profileParts: Buffer[];
}

const EXIF_NAME = "Exif\0\0";
const PROFILE_NAME = "ICC_PROFILE\0";

function readJpeg(view: Buffer): JpegParts {
  let offset = 2;
  let size: Pick<JpegParts, "width" | "height" | "components"> | null = null;
  let exif: Buffer | undefined;
  const profileParts: Buffer[] = [];
  let sawScan = false;
  let sawEnd = false;
  while (offset + 2 <= view.length) {
    if (view[offset] !== 0xff) throw corrupt("JPEG", "a marker is out of place");
    const marker = view[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0x00) throw corrupt("JPEG", "a marker is out of place");
    if (marker === 0xd9) { sawEnd = true; break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }
    if (offset + 4 > view.length) break;
    const length = view.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > view.length) throw corrupt("JPEG", "a segment runs past the end of the file");
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (marker > 0xc2) throw new AssetError("unsupported-type", "Only baseline and progressive JPEG are kept in the library.");
      if (length < 8) throw corrupt("JPEG", "the frame header is short");
      if (size !== null) throw corrupt("JPEG", "it has more than one frame header");
      size = { ...requireSize("JPEG", view.readUInt16BE(offset + 7), view.readUInt16BE(offset + 5)), components: view[offset + 9]! };
    } else if (!sawScan && (marker === 0xe1 || marker === 0xe2)) {
      const segment = view.subarray(offset + 4, offset + 2 + length);
      const isNamed = (name: string) => segment.toString("latin1", 0, name.length) === name;
      if (marker === 0xe1 && isNamed(EXIF_NAME)) exif ??= segment.subarray(EXIF_NAME.length);
      // Each piece starts with its number and how many there are.
      if (marker === 0xe2 && isNamed(PROFILE_NAME) && segment.length > PROFILE_NAME.length + 2) profileParts.push(segment.subarray(PROFILE_NAME.length));
    }
    offset += 2 + length;
    if (marker === 0xda) { sawScan = true; offset = skipScan(view, offset); }
  }
  if (size === null) throw corrupt("JPEG", "it has no frame header");
  if (!sawScan || !sawEnd) throw corrupt("JPEG", "it ends before its image data does");
  return { ...size, exif, profileParts };
}

/** Skips the entropy-coded data of a scan, up to the next marker that is not a restart marker. */
function skipScan(view: Buffer, from: number): number {
  let offset = from;
  while (offset + 1 < view.length) {
    const next = view.indexOf(0xff, offset);
    if (next === -1 || next + 1 >= view.length) return view.length;
    let marker = view[next + 1]!;
    let at = next;
    // Fill bytes: the last 0xff before the marker byte is the marker's prefix.
    while (marker === 0xff && at + 2 < view.length) { at += 1; marker = view[at + 1]!; }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) offset = at + 2;
    else if (marker === 0xff) return view.length;
    else return at;
  }
  return view.length;
}

/** The size a VP8 or VP8L bitstream gives for itself, or null when its header is not one. */
function webpBitstreamSize(view: Buffer, name: string, data: number, length: number): { width: number; height: number } | null {
  if (name === "VP8 " && length >= 10 && view[data + 3] === 0x9d && view[data + 4] === 0x01 && view[data + 5] === 0x2a) {
    return requireSize("WebP", view.readUInt16LE(data + 6) & 0x3fff, view.readUInt16LE(data + 8) & 0x3fff);
  }
  if (name === "VP8L" && length >= 5 && view[data] === 0x2f) {
    const bits = view.readUInt32LE(data + 1);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

function readWebp(view: Buffer): { width: number; height: number; profile?: Buffer } {
  if (view.length < 12) throw corrupt("WebP", "the RIFF header is incomplete");
  const limit = view.readUInt32LE(4) + 8;
  if (limit > view.length) throw corrupt("WebP", "the file is shorter than its header says");
  let canvas: { width: number; height: number } | null = null;
  let image: { width: number; height: number } | null = null;
  let profile: Buffer | undefined;
  let offset = 12;
  while (offset + 8 <= limit) {
    const name = view.toString("latin1", offset, offset + 4);
    const length = view.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + length > limit) throw corrupt("WebP", `the ${name} chunk runs past the end of the file`);
    if (name === "ANIM" || name === "ANMF" || (name === "VP8X" && length >= 1 && (view[data]! & 0x02) !== 0)) {
      throw new AssetError("animated", "Animated images are not kept in the library; use a still WebP.");
    }
    if (offset === 12 && name === "VP8X") {
      if (length < 10) throw corrupt("WebP", "the extended header is short");
      canvas = requireSize("WebP", 1 + view.readUIntLE(data + 4, 3), 1 + view.readUIntLE(data + 7, 3));
    } else if (name === "VP8 " || name === "VP8L") {
      const own = webpBitstreamSize(view, name, data, length);
      if (own === null) throw corrupt("WebP", `the ${name.trim()} image header is not valid`);
      if (image === null) image = own;
    } else if (offset === 12) throw corrupt("WebP", "the first chunk is not an image header");
    else if (name === "ICCP") profile ??= view.subarray(data, data + length);
    offset = data + length + (length & 1);
  }
  if (image === null) throw corrupt("WebP", "it has no image data");
  // The canvas and the bitstream must agree, so the size checked here is the size the decoder allocates.
  if (canvas !== null && (canvas.width !== image.width || canvas.height !== image.height)) {
    throw corrupt("WebP", "the canvas size and the image size differ");
  }
  return { ...image, profile };
}
