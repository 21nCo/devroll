import { inflateSync } from "node:zlib";
import type { AssetType } from "@diffpanel/storage";

// What decoded pixels leave out and an export still needs: the turn a browser gives a photo, and its colour profile.
// The library checked these files when they were added. Data that does not fit its own lengths is passed over here.

/** A larger profile is left out: a screen's takes a few hundred bytes, and each image carries its own. */
const MAX_PROFILE_BYTES = 1024 * 1024;

/**
 * The turn the EXIF data of an image asks for, from 2 to 8, or undefined when it is stored upright. Not for a WebP, which
 * a browser shows as stored.
 */
export function exifOrientation(type: AssetType, bytes: Buffer): number | undefined {
  const exif = type === "image/png" ? pngChunk(bytes, "eXIf")
    : type === "image/jpeg" ? jpegSegments(bytes, 0xe1).find((segment) => segment.toString("latin1", 0, 6) === "Exif\0\0")?.subarray(6) : undefined;
  if (!exif || exif.length < 8) return undefined;
  const order = exif.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return undefined;
  const short = (at: number) => order === "II" ? exif.readUInt16LE(at) : exif.readUInt16BE(at);
  const long = (at: number) => order === "II" ? exif.readUInt32LE(at) : exif.readUInt32BE(at);
  const directory = long(4);
  if (short(2) !== 42 || directory + 2 > exif.length) return undefined;
  for (let entry = directory + 2, left = short(directory); left > 0 && entry + 12 <= exif.length; entry += 12, left -= 1) {
    if (short(entry) !== 0x0112) continue;
    const value = short(entry + 2) === 3 && long(entry + 4) === 1 ? short(entry + 8) : 1;
    return value >= 2 && value <= 8 ? value : undefined;
  }
  return undefined;
}

/** The ICC profile an image embeds. Only one for RGB, which is what the decoders give. */
export function colourProfile(type: AssetType, bytes: Buffer): Buffer | undefined {
  const profile = type === "image/png" ? pngProfile(bytes) : type === "image/jpeg" ? jpegProfile(bytes) : webpProfile(bytes);
  const usable = profile && profile.length >= 128 && profile.length <= MAX_PROFILE_BYTES && profile.toString("latin1", 16, 20) === "RGB ";
  return usable ? profile : undefined;
}

/** The data of the segments with one marker, up to the image data. */
function jpegSegments(bytes: Buffer, wanted: number): Buffer[] {
  const found: Buffer[] = [];
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xda) break;
    const end = at + 2 + bytes.readUInt16BE(at + 2);
    if (marker === wanted) found.push(bytes.subarray(at + 4, end));
    at = end;
  }
  return found;
}

/** A profile over 64 KB is in several segments, each with its number and how many there are. */
function jpegProfile(bytes: Buffer): Buffer | undefined {
  const parts = jpegSegments(bytes, 0xe2).filter((segment) => segment.length > 14 && segment.toString("latin1", 0, 12) === "ICC_PROFILE\0")
    .sort((a, b) => a[12]! - b[12]!);
  if (!parts.length || !parts.every((part, index) => part[12] === index + 1 && part[13] === parts.length)) return undefined;
  return Buffer.concat(parts.map((part) => part.subarray(14)));
}

/** The data of a PNG's first chunk with this name, in front of the image data. */
function pngChunk(bytes: Buffer, wanted: string): Buffer | undefined {
  for (let at = 8; at + 12 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    const name = bytes.toString("latin1", at + 4, at + 8);
    if (name === wanted) return bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at));
    if (name === "IDAT") return undefined;
  }
  return undefined;
}

function pngProfile(bytes: Buffer): Buffer | undefined {
  const data = pngChunk(bytes, "iCCP");
  if (!data) return undefined;
  try {
    // The profile's name, a zero byte and the compression method, then the compressed profile.
    return inflateSync(data.subarray(data.indexOf(0) + 2), { maxOutputLength: MAX_PROFILE_BYTES });
  } catch {
    return undefined;
  }
}

function webpProfile(bytes: Buffer): Buffer | undefined {
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4);
    if (bytes.toString("latin1", at, at + 4) === "ICCP") return bytes.subarray(at + 8, at + 8 + length);
    at += 8 + length + (length % 2);
  }
  return undefined;
}
