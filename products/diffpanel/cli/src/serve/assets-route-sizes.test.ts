import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { AssetStore } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startReviewDaemon } from "./index.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// A synthetic 8x4 baseline JPEG filled with a solid blue colour.
const BASELINE_JPEG_8X4 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0o" +
  "MCUoKSgBBwcHCggKEwoKEygaFhooKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKP/AABEIAAQACAMBEQAC" +
  "EQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEV" +
  "UtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeo" +
  "qaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIE" +
  "BAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZ" +
  "WmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T1" +
  "9vf4+fr/2gAMAwEAAhEDEQA/AOcr9NPz0//Z",
  "base64",
);

function pngChunk(name: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, tail]);
}

function solidPng(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    for (let x = 0; x < width; x += 1) raw.set(rgb, row + 1 + x * 3);
  }
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

/** Inserts an EXIF APP1 segment with Orientation=6 (90° CW) and 144 dpi X/Y resolution right after SOI. */
function withExifOrientationAndResolution(jpeg: Buffer, orientation: number, dpi: number): Buffer {
  const tiff = Buffer.alloc(78);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(0x002a, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(4, 8);
  const entry = (index: number, tag: number, type: number, count: number, writeValue: (offset: number) => void) => {
    const at = 10 + index * 12;
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    writeValue(at + 8);
  };
  // Tags in ascending order: Orientation (0x0112), XResolution (0x011a), YResolution (0x011b), ResolutionUnit (0x0128).
  entry(0, 0x0112, 3, 1, (at) => tiff.writeUInt16BE(orientation, at));
  entry(1, 0x011a, 5, 1, (at) => tiff.writeUInt32BE(62, at));
  entry(2, 0x011b, 5, 1, (at) => tiff.writeUInt32BE(70, at));
  entry(3, 0x0128, 3, 1, (at) => tiff.writeUInt16BE(2, at));
  tiff.writeUInt32BE(0, 58);
  tiff.writeUInt32BE(dpi, 62);
  tiff.writeUInt32BE(1, 66);
  tiff.writeUInt32BE(dpi, 70);
  tiff.writeUInt32BE(1, 74);

  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(2 + payload.length, 2);
  payload.copy(app1, 4);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

describe("library diff stored image sizes", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let store: AssetStore;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-assets-route-sizes-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    store = await AssetStore.open(home);
  });

  afterEach(async () => {
    store?.close();
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  const diffJson = async (before: string, after: string) => {
    const response = await fetch(`${daemon.url}/api/assets/diff.json?before=${before}&after=${after}`, {
      headers: { authorization: `Bearer ${daemon.info.token}` },
      signal: AbortSignal.timeout(8_000),
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<Record<string, unknown>>;
  };

  it("returns each image's stored size alongside the canvas size for a pair of different sizes", async () => {
    const wide = (await store.addBytes(solidPng(6, 2, [20, 40, 60]))).asset;
    const tall = (await store.addBytes(solidPng(4, 5, [200, 40, 60]))).asset;

    const first = await diffJson(wide.ref, tall.ref);
    // On the 6x5 canvas, the 2x3 bottom-right corner lies outside both images, so 24 of 30 pixels differ.
    expect(first).toEqual({
      beforeRef: wide.ref,
      afterRef: tall.ref,
      beforeSize: { width: 6, height: 2 },
      afterSize: { width: 4, height: 5 },
      width: 6,
      height: 5,
      changedPixels: 24,
      totalPixels: 30,
      score: 0.8,
      areas: [{ x: 0, y: 0, width: 6, height: 5 }],
    });

    // A second request reads the stored diff row and still returns both image sizes.
    expect(await diffJson(wide.ref, tall.ref)).toEqual(first);

    // Reversing the pair swaps beforeSize and afterSize while keeping the same canvas size.
    const reversed = await diffJson(tall.ref, wide.ref);
    expect(reversed).toMatchObject({
      beforeRef: tall.ref,
      afterRef: wide.ref,
      beforeSize: { width: 4, height: 5 },
      afterSize: { width: 6, height: 2 },
      width: 6,
      height: 5,
      totalPixels: 30,
    });
  });

  it("returns stored pixel sizes for a JPEG carrying EXIF orientation and resolution tags", async () => {
    // Stored as 8x4; EXIF Orientation=6 would rotate to 4x8 and 144 dpi would scale display size.
    const jpegWithExif = withExifOrientationAndResolution(BASELINE_JPEG_8X4, 6, 144);
    expect(jpegWithExif.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(true);

    const exifAsset = (await store.addBytes(jpegWithExif)).asset;
    const pngAsset = (await store.addBytes(solidPng(4, 6, [220, 40, 20]))).asset;
    expect({ width: exifAsset.width, height: exifAsset.height }).toEqual({ width: 8, height: 4 });

    expect(await diffJson(exifAsset.ref, pngAsset.ref)).toMatchObject({
      beforeRef: exifAsset.ref,
      afterRef: pngAsset.ref,
      beforeSize: { width: 8, height: 4 },
      afterSize: { width: 4, height: 6 },
      width: 8,
      height: 6,
      totalPixels: 48,
    });

    expect(await diffJson(pngAsset.ref, exifAsset.ref)).toMatchObject({
      beforeRef: pngAsset.ref,
      afterRef: exifAsset.ref,
      beforeSize: { width: 4, height: 6 },
      afterSize: { width: 8, height: 4 },
      width: 8,
      height: 6,
      totalPixels: 48,
    });
  });
});
