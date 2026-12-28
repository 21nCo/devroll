import type { AssetType, ImageMetadata } from "@diffpanel/storage";

// What an export takes from an image beside its pixels: the turn a browser gives a photo, and its colour profile.

/**
 * The turn the EXIF data of an image asks for, from 2 to 8, or undefined when it is stored upright. Not for a WebP, which
 * a browser shows as stored.
 */
export function exifOrientation(type: AssetType, { exif }: ImageMetadata): number | undefined {
  if (type === "image/webp") return undefined;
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

const HEADER_BYTES = 128;

/**
 * The ICC profile for the decoded pixels, which are always RGB. A grey image's profile is made into one for RGB. Any
 * other profile is left out, also one for grey in an image with colours, as a browser does.
 */
export function colourProfile({ gray, profile }: ImageMetadata): Buffer | undefined {
  if (!profile || profile.length < HEADER_BYTES) return undefined;
  const space = profile.toString("latin1", 16, 20);
  if (space === "RGB ") return profile;
  return space === "GRAY" && gray ? rgbFromGray(profile) : undefined;
}

/** The red, green and blue of sRGB as an ICC profile holds them. For equal shares of all three, any primaries give the same grey. */
const PRIMARIES = {
  rXYZ: [0x6fa2, 0x38f5, 0x0390],
  gXYZ: [0x6299, 0xb785, 0x18da],
  bXYZ: [0x24a0, 0x0f84, 0xb6cf],
};

/** An RGB profile whose three channels follow the one curve of a grey profile, so equal channels show the same grey. */
function rgbFromGray(profile: Buffer): Buffer | undefined {
  const tags = readTags(profile);
  const curve = tags.get("kTRC");
  if (!curve) return undefined;
  const kept = ["desc", "cprt", "wtpt"].flatMap((name) => tags.has(name) ? [[name, tags.get(name)!] as const] : []);
  const primaries = Object.entries(PRIMARIES).map(([name, values]) => {
    const data = Buffer.alloc(20);
    data.write("XYZ ", "latin1");
    values.forEach((value, index) => data.writeUInt32BE(value, 8 + index * 4));
    return [name, data] as const;
  });
  const header = Buffer.from(profile.subarray(0, HEADER_BYTES));
  header.write("mntrRGB XYZ ", 12, "latin1");
  // The profile's own checksum. Zeros say that there is none.
  header.fill(0, 84, 100);
  return writeProfile(header, [...kept, ...primaries, ...["rTRC", "gTRC", "bTRC"].map((name) => [name, curve] as const)]);
}

function readTags(profile: Buffer): Map<string, Buffer> {
  const tags = new Map<string, Buffer>();
  if (profile.length < HEADER_BYTES + 4) return tags;
  for (let at = HEADER_BYTES + 4, left = profile.readUInt32BE(HEADER_BYTES); left > 0 && at + 12 <= profile.length; at += 12, left -= 1) {
    const start = profile.readUInt32BE(at + 4);
    const end = start + profile.readUInt32BE(at + 8);
    if (end <= profile.length) tags.set(profile.toString("latin1", at, at + 4), profile.subarray(start, end));
  }
  return tags;
}

function writeProfile(header: Buffer, tags: (readonly [name: string, data: Buffer])[]): Buffer {
  const table = Buffer.alloc(4 + tags.length * 12);
  table.writeUInt32BE(tags.length, 0);
  const parts = [header, table];
  let end = HEADER_BYTES + table.length;
  tags.forEach(([name, data], index) => {
    const at = 4 + index * 12;
    table.write(name, at, "latin1");
    table.writeUInt32BE(end, at + 4);
    table.writeUInt32BE(data.length, at + 8);
    // Each tag starts at a multiple of 4.
    const padded = Buffer.concat([data, Buffer.alloc(-data.length & 3)]);
    parts.push(padded);
    end += padded.length;
  });
  header.writeUInt32BE(end, 0);
  return Buffer.concat(parts);
}
