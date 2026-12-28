import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { chunk, jpegImage, png, riff, vp8l, vp8x, webpChunk } from "./image-fixture.js";
import { readImageMetadata } from "./index.js";

describe("what an image says beside its pixels", () => {
  const profile = Buffer.from("synthetic profile");
  const exif = Buffer.from("synthetic exif");
  const named = (name: string, data: Buffer) => Buffer.concat([Buffer.from(name, "latin1"), data]);

  it("is read from a PNG, in front of its pixels", () => {
    const [still, split] = [png(2, 2), 8 + 12 + 13];
    const chunks = [chunk("iCCP", named("Sample\0\0", deflateSync(profile))), chunk("eXIf", exif)];
    expect(readImageMetadata("image/png", Buffer.concat([still.subarray(0, split), ...chunks, still.subarray(split)]))).toEqual({ gray: false, exif, profile });
    const end = still.length - 12;
    expect(readImageMetadata("image/png", Buffer.concat([still.subarray(0, end), ...chunks, still.subarray(end)]))).toEqual({ gray: false });
    const damaged = Buffer.concat([still.subarray(0, split), chunk("iCCP", named("Sample\0\0", profile)), still.subarray(split)]);
    expect(readImageMetadata("image/png", damaged)).toEqual({ gray: false });
  });

  it("is read from a JPEG, also after a marker without a length and with the profile in pieces", () => {
    const segment = (marker: number, data: Buffer) => {
      const head = Buffer.from([0xff, marker, 0, 0]);
      head.writeUInt16BE(data.length + 2, 2);
      return Buffer.concat([head, data]);
    };
    const piece = (number: number, total: number, data: Buffer) => segment(0xe2, named("ICC_PROFILE\0", Buffer.concat([Buffer.from([number, total]), data])));
    const still = jpegImage(8, 8);
    const read = (...segments: Buffer[]) => readImageMetadata("image/jpeg", Buffer.concat([still.subarray(0, 2), Buffer.from([0xff, 0x01]), ...segments, still.subarray(2)]));
    expect(read(segment(0xe1, named("Exif\0\0", exif)), piece(2, 2, profile.subarray(5)), piece(1, 2, profile.subarray(0, 5)))).toEqual({ gray: false, exif, profile });
    expect(read(piece(1, 2, profile))).toEqual({ gray: false });
  });

  it("is the profile alone for a WebP", () => {
    const parts = [vp8x(2, 2), webpChunk("ICCP", profile), vp8l(2, 2), webpChunk("EXIF", exif)];
    expect(readImageMetadata("image/webp", riff(...parts))).toEqual({ gray: false, profile });
  });
});
