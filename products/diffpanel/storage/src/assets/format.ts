import { crc32 } from "node:zlib";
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
  if (startsWith(view, PNG_MAGIC)) info = { type: "image/png", ...readPng(view) };
  else if (startsWith(view, [0xff, 0xd8, 0xff])) info = { type: "image/jpeg", ...readJpeg(view) };
  else if (view.length >= 12 && view.toString("latin1", 0, 4) === "RIFF" && view.toString("latin1", 8, 12) === "WEBP") {
    info = { type: "image/webp", ...readWebp(view) };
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

export function tooLarge(actual: number): AssetError {
  return new AssetError("too-large", `The file is ${actual} bytes; the limit is ${MAX_ASSET_BYTES} bytes.`, {
    name: "maxBytes", max: MAX_ASSET_BYTES, actual,
  });
}

function startsWith(view: Buffer, magic: number[]): boolean {
  return view.length >= magic.length && magic.every((byte, index) => view[index] === byte);
}

function looksLikeSvg(view: Buffer): boolean {
  const head = view.toString("utf8", 0, 2048).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return head.startsWith("<svg") || ((head.startsWith("<?xml") || head.startsWith("<!doctype svg") || head.startsWith("<!--")) && head.includes("<svg"));
}

function corrupt(kind: string, detail: string): AssetError {
  return new AssetError("corrupt-image", `The ${kind} file is damaged: ${detail}.`);
}

function requireSize(kind: string, width: number, height: number): { width: number; height: number } {
  if (width < 1 || height < 1) throw corrupt(kind, "the image has no pixels");
  return { width, height };
}

function readPng(view: Buffer): { width: number; height: number } {
  let offset = PNG_MAGIC.length;
  let size: { width: number; height: number } | null = null;
  let sawData = false;
  while (offset + 12 <= view.length) {
    const length = view.readUInt32BE(offset);
    const name = view.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > view.length) throw corrupt("PNG", `the ${name} chunk runs past the end of the file`);
    if (crc32(view.subarray(offset + 4, offset + 8 + length)) !== view.readUInt32BE(end - 4)) {
      throw corrupt("PNG", `the ${name} chunk fails its checksum`);
    }
    if (size === null) {
      if (name !== "IHDR" || length !== 13) throw corrupt("PNG", "the header chunk is missing");
      size = requireSize("PNG", view.readUInt32BE(offset + 8), view.readUInt32BE(offset + 12));
    } else if (name === "acTL" && !sawData) {
      throw new AssetError("animated", "Animated images are not kept in the library; use a still PNG.");
    } else if (name === "IDAT") {
      sawData = true;
    } else if (name === "IEND") {
      if (!sawData) throw corrupt("PNG", "it has no image data");
      return size;
    }
    offset = end;
  }
  throw corrupt("PNG", "it ends before its last chunk");
}

function readJpeg(view: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset + 4 <= view.length) {
    if (view[offset] !== 0xff) throw corrupt("JPEG", "a marker is out of place");
    const marker = view[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = view.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > view.length) throw corrupt("JPEG", "a segment runs past the end of the file");
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (marker > 0xc2) throw new AssetError("unsupported-type", "Only baseline and progressive JPEG are kept in the library.");
      if (length < 8) throw corrupt("JPEG", "the frame header is short");
      return requireSize("JPEG", view.readUInt16BE(offset + 7), view.readUInt16BE(offset + 5));
    }
    offset += 2 + length;
  }
  throw corrupt("JPEG", "it has no frame header");
}

function readWebp(view: Buffer): { width: number; height: number } {
  if (view.readUInt32LE(4) + 8 > view.length) throw corrupt("WebP", "the file is shorter than its header says");
  let size: { width: number; height: number } | null = null;
  let offset = 12;
  while (offset + 8 <= view.length) {
    const name = view.toString("latin1", offset, offset + 4);
    const length = view.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + length > view.length) throw corrupt("WebP", `the ${name} chunk runs past the end of the file`);
    if (name === "ANIM" || name === "ANMF" || (name === "VP8X" && length >= 1 && (view[data]! & 0x02) !== 0)) {
      throw new AssetError("animated", "Animated images are not kept in the library; use a still WebP.");
    }
    if (size === null) {
      if (name === "VP8X" && length >= 10) size = requireSize("WebP", 1 + view.readUIntLE(data + 4, 3), 1 + view.readUIntLE(data + 7, 3));
      else if (name === "VP8 " && length >= 10 && view[data + 3] === 0x9d && view[data + 4] === 0x01 && view[data + 5] === 0x2a) {
        size = requireSize("WebP", view.readUInt16LE(data + 6) & 0x3fff, view.readUInt16LE(data + 8) & 0x3fff);
      } else if (name === "VP8L" && length >= 5 && view[data] === 0x2f) {
        const bits = view.readUInt32LE(data + 1);
        size = { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      } else throw corrupt("WebP", "the first chunk is not an image header");
    }
    offset = data + length + (length & 1);
  }
  if (size === null) throw corrupt("WebP", "it has no image header");
  return size;
}
