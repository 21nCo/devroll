import { crc32, deflateSync } from "node:zlib";

// Synthetic images and colour profiles for the export tests.

/** A solid 8 by 8 PNG, grey for one channel and coloured for three, with chunks in front of its pixels. */
export function solidPng(channels: [number] | [number, number, number], ...chunks: Buffer[]): Buffer {
  const header = Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, channels.length === 1 ? 0 : 2, 0, 0, 0]);
  const rows = Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([0, ...Array.from({ length: 8 }, () => channels).flat()])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header), ...chunks,
    pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
}

export function pngChunk(name: string, data: Uint8Array): Buffer {
  const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from(name, "latin1"), data, Buffer.alloc(4)]);
  chunk.writeUInt32BE(data.length, 0);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export const profileChunk = (icc: Uint8Array) => pngChunk("iCCP", Buffer.concat([Buffer.from("Sample\0\0", "latin1"), deflateSync(icc)]));

const fixed = (value: number) => Math.round(value * 65536);
function numbers(type: string, ...values: number[]): Buffer {
  const data = Buffer.alloc(8 + values.length * 4);
  data.write(type, "latin1");
  values.forEach((value, index) => data.writeInt32BE(fixed(value), 8 + index * 4));
  return data;
}
/** A curve that is one gamma. */
function gammaCurve(gamma: number): Buffer {
  const data = Buffer.alloc(14);
  data.write("curv", "latin1");
  data.writeUInt32BE(1, 8);
  data.writeUInt16BE(Math.round(gamma * 256), 12);
  return data;
}
function text(type: "desc" | "text", words: string): Buffer {
  const ascii = Buffer.from(`${words}\0`, "latin1");
  if (type === "text") return Buffer.concat([Buffer.from("text\0\0\0\0", "latin1"), ascii]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(ascii.length);
  // After the words come their empty Unicode and Macintosh forms.
  return Buffer.concat([Buffer.from("desc\0\0\0\0", "latin1"), length, ascii, Buffer.alloc(78)]);
}

function iccProfile(space: "RGB " | "GRAY", tags: [name: string, data: Buffer][]): Buffer {
  const all = [["desc", text("desc", "Sample")], ["cprt", text("text", "Synthetic")], ["wtpt", numbers("XYZ ", 0.9642, 1, 0.8249)], ...tags] as const;
  const head = Buffer.alloc(128 + 4 + all.length * 12);
  head.writeUInt32BE(0x02400000, 8);
  head.write(`mntr${space}XYZ `, 12, "latin1");
  head.writeUInt16BE(2026, 24);
  head.writeUInt16BE(1, 26);
  head.writeUInt16BE(1, 28);
  head.write("acsp", 36, "latin1");
  numbers("", 0.9642, 1, 0.8249).copy(head, 68, 8);
  head.writeUInt32BE(all.length, 128);
  const parts = [head];
  let end = head.length;
  all.forEach(([name, data], index) => {
    head.write(name, 132 + index * 12, "latin1");
    head.writeUInt32BE(end, 136 + index * 12);
    head.writeUInt32BE(data.length, 140 + index * 12);
    const padded = Buffer.concat([data, Buffer.alloc(-data.length & 3)]);
    parts.push(padded);
    end += padded.length;
  });
  head.writeUInt32BE(end, 0);
  return Buffer.concat(parts);
}

/** The Display P3 colours with a plain gamma, and optionally a private tag of this many bytes. */
export const wideProfile = (extra = 0) => iccProfile("RGB ", [
  ["rXYZ", numbers("XYZ ", 0.5151, 0.2412, -0.0011)], ["gXYZ", numbers("XYZ ", 0.292, 0.6922, 0.0419)], ["bXYZ", numbers("XYZ ", 0.1571, 0.0666, 0.7841)],
  ["rTRC", gammaCurve(2.2)], ["gTRC", gammaCurve(2.2)], ["bTRC", gammaCurve(2.2)],
  ...(extra ? [["priv", Buffer.alloc(extra, 7)] as [string, Buffer]] : []),
]);
export const grayProfile = (gamma: number) => iccProfile("GRAY", [["kTRC", gammaCurve(gamma)]]);
