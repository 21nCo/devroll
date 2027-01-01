import { createHash } from "node:crypto";
import { DesignplaneFileError, errnoCode } from "./errors.js";
import { readFileInside } from "./paths.js";

const LARGEST_PICTURE = 16 * 1024 * 1024;

/** The kind of picture a file holds by its first bytes, whatever its name says; null for anything else. */
function pictureType(data: Buffer): string | null {
  const starts = (bytes: string, at = 0) => data.subarray(at, at + bytes.length).equals(Buffer.from(bytes, "latin1"));
  if (starts("\x89PNG\r\n\x1a\n")) return "png";
  if (starts("\xff\xd8\xff")) return "jpeg";
  if (starts("GIF87a") || starts("GIF89a")) return "gif";
  if (starts("RIFF") && starts("WEBP", 8)) return "webp";
  if (starts("ftypavif", 4)) return "avif";
  if (starts("\0\0\x01\0")) return "x-icon";
  return svgStart(data.toString("utf8")) ? "svg+xml" : null;
}

function svgStart(text: string): boolean {
  const opening = /\s*(<\?xml\b|<!--|<!doctype\s+svg\b|<svg(?=[\s/>]))/iy;
  const doctype = /<!--|<\?|["'[\]>]/g;
  let at = 0;
  while (at < text.length) {
    opening.lastIndex = at;
    const tag = opening.exec(text)?.[1]?.toLowerCase();
    if (tag === "<svg") return true;
    if (tag === undefined) return false;
    const end = tag === "<!--" ? "-->" : tag === "<?xml" ? "?>" : null;
    if (end !== null) {
      const close = text.indexOf(end, opening.lastIndex);
      if (close < 0) return false;
      at = close + end.length;
      continue;
    }
    doctype.lastIndex = opening.lastIndex;
    let subset = false;
    for (let token = doctype.exec(text); token; token = doctype.exec(text)) {
      const mark = token[0];
      if (mark === ">" && !subset) break;
      if (mark === "[" || mark === "]") subset = mark === "[";
      if (mark !== ">" && mark !== "[" && mark !== "]") {
        const end = mark === "<!--" ? "-->" : mark === "<?" ? "?>" : mark;
        const close = text.indexOf(end, doctype.lastIndex);
        if (close < 0) return false;
        doctype.lastIndex = close + end.length;
      }
    }
    if (doctype.lastIndex === 0) return false;
    at = doctype.lastIndex;
  }
  return false;
}

async function readPictureFile(projectRoot: string, path: string, checkPath?: (real: string) => void): Promise<{ readonly type: string; readonly data: Buffer }> {
  const label = `picture ${JSON.stringify(path)}`;
  try {
    const data = await readFileInside(projectRoot, path, label, LARGEST_PICTURE, true, checkPath);
    const type = pictureType(data);
    if (type === null) throw new DesignplaneFileError("invalid_request", `The ${label} is not a picture Designplane can show (PNG, JPEG, GIF, WebP, AVIF, SVG or ICO).`);
    return { type, data };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") throw new DesignplaneFileError("not_found", `The ${label} is not there.`, { cause: error });
    throw error;
  }
}

/** A picture of the project as a `data:` address. Links are followed now, not when `assets.json` was checked. */
export async function readProjectPicture(projectRoot: string, path: string, checkPath?: (real: string) => void): Promise<string> {
  const { type, data } = await readPictureFile(projectRoot, path, checkPath);
  return `data:image/${type};base64,${data.toString("base64")}`;
}

/** A checked picture's revision without its data address. */
export async function projectPictureDigest(projectRoot: string, path: string): Promise<string> {
  const { data } = await readPictureFile(projectRoot, path);
  return createHash("sha256").update(data).digest("hex");
}

export interface PictureSize {
  readonly width: number;
  readonly height: number;
  /** Drawn by numbers: it is as sharp at every size, so only its proportions count. */
  readonly vector: boolean;
}

function jpegSize(data: Buffer): [number, number] | null {
  let at = 2;
  while (at + 9 <= data.length && data[at] === 0xff) {
    const marker = data[at + 1]!;
    if (marker === 0xff) at += 1;
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
    else at += 2 + data.readUInt16BE(at + 2);
  }
  return null;
}

function webpSize(data: Buffer): [number, number] | null {
  switch (data.toString("latin1", 12, 16)) {
    case "VP8X": return [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1];
    case "VP8 ": return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    case "VP8L": {
      const bits = data.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, (bits >>> 14 & 0x3fff) + 1];
    }
    default: return null;
  }
}

/** The largest picture in an icon file. */
function iconSize(data: Buffer): [number, number] | null {
  const sides = Array.from({ length: data.readUInt16LE(4) }, (_, index): [number, number] => [data[6 + index * 16]! || 256, data[7 + index * 16]! || 256]);
  return sides.sort((a, b) => b[0] - a[0])[0] ?? null;
}

function svgSize(data: Buffer): [number, number] | null {
  const root = /<svg(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(data.toString("utf8"))?.[0] ?? "";
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root)?.[1]?.trim();
  const [width, height] = [attribute("width"), attribute("height")].map((value) => (value !== undefined && /^[\d.]+(?:px)?$/.test(value) ? Number.parseFloat(value) : null));
  if (width && height) return [width, height];
  const box = (attribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  return box.length === 4 && box[2]! > 0 && box[3]! > 0 ? [box[2]!, box[3]!] : null;
}

/** The size a picture of the project has of its own; null for a file that does not say it in a way read here. */
export async function measureProjectPicture(projectRoot: string, path: string): Promise<PictureSize | null> {
  const { type, data } = await readPictureFile(projectRoot, path);
  let size: [number, number] | null = null;
  try {
    if (type === "png") size = [data.readUInt32BE(16), data.readUInt32BE(20)];
    else if (type === "gif") size = [data.readUInt16LE(6), data.readUInt16LE(8)];
    else if (type === "jpeg") size = jpegSize(data);
    else if (type === "webp") size = webpSize(data);
    else if (type === "x-icon") size = iconSize(data);
    else if (type === "svg+xml") size = svgSize(data);
  } catch (error) {
    // The file ends before its size.
    if (!(error instanceof RangeError)) throw error;
  }
  return size && size[0] > 0 && size[1] > 0 ? { width: size[0], height: size[1], vector: type === "svg+xml" } : null;
}
