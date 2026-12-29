import { crc32 } from "node:zlib";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

// Synthetic images for the image metadata tests.

export const png = (width: number, height: number) => PNG.sync.write(new PNG({ width, height }));

export const jpegImage = (width: number, height: number) => jpeg.encode({ data: Buffer.alloc(width * height * 4, 128), width, height }, 80).data;

/** A PNG chunk: length, name, data and checksum. */
export function chunk(name: string, data: Buffer): Buffer {
  const whole = Buffer.concat([Buffer.alloc(4), Buffer.from(name, "latin1"), data, Buffer.alloc(4)]);
  whole.writeUInt32BE(data.length);
  whole.writeUInt32BE(crc32(whole.subarray(4, -4)), whole.length - 4);
  return whole;
}

/** A WebP chunk: name, length and data, padded to an even length. */
export function webpChunk(name: string, data: Buffer): Buffer {
  const whole = Buffer.concat([Buffer.from(name, "latin1"), Buffer.alloc(4), data, Buffer.alloc(data.length % 2)]);
  whole.writeUInt32LE(data.length, 4);
  return whole;
}

/** A WebP file is one RIFF chunk around the others. */
export const riff = (...chunks: Buffer[]) => webpChunk("RIFF", Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]));

/** The extended header, with the size of the canvas. */
export function vp8x(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return webpChunk("VP8X", data);
}

/** A lossless image chunk that claims a size; only its header is real. */
export function vp8l(width: number, height: number): Buffer {
  const data = Buffer.from([0x2f, 0, 0, 0, 0, 0, 0, 0]);
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return webpChunk("VP8L", data);
}
