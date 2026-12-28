import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssetError, AssetStore, MAX_ASSET_BYTES, MAX_DIFF_PIXELS, readImageMetadata, type AssetErrorCode } from "./index.js";

// A 1 x 1 lossless WebP, made by the reference encoder.
const WEBP_1X1 = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");

function png(width: number, height: number, fill: [number, number, number, number] = [10, 20, 30, 255]): Buffer {
  const image = new PNG({ width, height });
  for (let at = 0; at < image.data.length; at += 4) image.data.set(fill, at);
  return PNG.sync.write(image);
}

function jpegImage(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4, 128);
  return jpeg.encode({ data, width, height }, 80).data;
}

function chunk(name: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** The still PNG with an animation control chunk ahead of its data, which makes it an animated PNG. */
function animatedPng(): Buffer {
  const still = png(2, 2);
  const split = 8 + 12 + 13;
  return Buffer.concat([still.subarray(0, split), chunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), still.subarray(split)]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function ihdr(width: number, height: number, interlace = 0, bitDepth = 8): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data.set([bitDepth, 6, 0, 0, interlace], 8);
  return chunk("IHDR", data);
}

/** A lossless WebP image chunk that claims a size; only its header is real. */
function vp8l(width: number, height: number): Buffer {
  const data = Buffer.alloc(8);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return webpChunk("VP8L", data);
}

function vp8x(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return webpChunk("VP8X", data);
}

function riff(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function webpChunk(name: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(name, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
}

async function rejection(promise: Promise<unknown>): Promise<AssetError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AssetError);
  return error as AssetError;
}

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

describe("assets store", () => {
  let home: string;
  let store: AssetStore;
  const opened: AssetStore[] = [];

  async function open(hooks?: Parameters<typeof AssetStore.open>[1]): Promise<AssetStore> {
    const next = await AssetStore.open(home, hooks);
    opened.push(next);
    return next;
  }

  function rows(table: string): number {
    const database = new Database(join(home, "assets.sqlite"), { readonly: true });
    try {
      return (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    } finally {
      database.close();
    }
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-assets-"));
    store = await open();
  });

  afterEach(async () => {
    for (const next of opened.splice(0)) next.close();
    await rm(home, { recursive: true, force: true });
  });

  describe("adding", () => {
    it("returns a sha256 ref and a record for a PNG, a JPEG and a WebP", async () => {
      const added = await store.addBytes(png(3, 2));
      expect(added.created).toBe(true);
      expect(added.asset).toMatchObject({ type: "image/png", width: 3, height: 2 });
      expect(added.asset.ref).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(added.asset.bytes).toBe(png(3, 2).length);
      expect(Date.parse(added.asset.createdAt)).not.toBeNaN();

      expect((await store.addBytes(jpegImage(5, 4))).asset).toMatchObject({ type: "image/jpeg", width: 5, height: 4 });
      expect((await store.addBytes(WEBP_1X1)).asset).toMatchObject({ type: "image/webp", width: 1, height: 1 });
    });

    it("keeps the file at assets/sha256/<2 hex>/<64 hex>.<ext>", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      const hex = asset.ref.slice("sha256:".length);
      const path = join(store.assetsPath, "sha256", hex.slice(0, 2), `${hex}.png`);
      expect(store.pathOf(asset.ref)).toBe(path);
      expect(await readFile(path)).toEqual(png(2, 2));
    });

    it("gives one ref, one stored file and one row for the same file added twice", async () => {
      const first = await store.addBytes(png(4, 4));
      const second = await store.addBytes(Buffer.from(png(4, 4)));
      expect(second.asset).toEqual(first.asset);
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(await files(join(store.assetsPath, "sha256"))).toHaveLength(1);
      expect(rows("assets")).toBe(1);
    });

    it("gives different refs for different bytes", async () => {
      const first = await store.addBytes(png(4, 4));
      const second = await store.addBytes(png(4, 4, [200, 0, 0, 255]));
      expect(second.asset.ref).not.toBe(first.asset.ref);
      expect(rows("assets")).toBe(2);
    });

    it("adds a file by path", async () => {
      const path = join(home, "shot.png");
      await writeFile(path, png(2, 3));
      const added = await store.addFile(path);
      expect(added.asset).toMatchObject({ width: 2, height: 3 });
      expect((await store.addBytes(png(2, 3))).asset.ref).toBe(added.asset.ref);
    });

    it("stores the bytes it was given when the caller reuses its buffer while the add is pending", async () => {
      const bytes = Buffer.from(png(4, 4));
      const pending = store.addBytes(bytes);
      bytes.fill(0);
      const { asset } = await pending;
      expect(await readFile(store.pathOf(asset.ref))).toEqual(png(4, 4));
      expect(asset.ref).toBe((await store.addBytes(png(4, 4))).asset.ref);
    });

    it("reads a JPEG with fill bytes before a comment after its scan", async () => {
      const bytes = jpegImage(2, 2);
      const end = bytes.length - 2;
      const comment = Buffer.concat([Buffer.from([0xff, 0xff, 0xfe, 0x00, 0x06]), Buffer.from([0xff, 0xd9, 0xff, 0xc0])]);
      const padded = Buffer.concat([bytes.subarray(0, end), comment, bytes.subarray(end)]);
      expect((await store.addBytes(padded)).asset).toMatchObject({ type: "image/jpeg", width: 2, height: 2 });
    });

    it("ignores an animation chunk outside the RIFF container of a still WebP", async () => {
      const trailing = webpChunk("ANIM", Buffer.alloc(6));
      expect((await store.addBytes(Buffer.concat([WEBP_1X1, trailing]))).asset.type).toBe("image/webp");
    });

    it("rejects a path that is not a regular file", async () => {
      expect((await rejection(store.addFile(home))).code).toBe("unsupported-type");
    });

    it("names a truncated UTF-16BE SVG instead of failing on it", async () => {
      const text = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf16le").swap16();
      const error = await rejection(store.addBytes(Buffer.concat([Buffer.from([0xfe, 0xff]), text, Buffer.from([0x00])])));
      expect(error.code).toBe("svg");
    });

    it("rejects a file that grew past the limit after it was measured", async () => {
      const path = join(home, "grown.png");
      await writeFile(path, Buffer.concat([png(2, 2), Buffer.alloc(MAX_ASSET_BYTES + 100)]));
      expect((await rejection(store.addFile(path))).code).toBe("too-large");
    });

    it("keeps a record across reopening the library", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      store.close();
      expect((await open()).get(asset.ref)).toEqual(asset);
    });

    it("leaves one file and one row when the same bytes are added together", async () => {
      const second = await open();
      const bytes = png(40, 40);
      const results = await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? store : second).addBytes(bytes)));
      expect(new Set(results.map((result) => result.asset.ref)).size).toBe(1);
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(await files(join(store.assetsPath, "sha256"))).toHaveLength(1);
      expect(await readdir(join(store.assetsPath, "tmp"))).toEqual([]);
      expect(rows("assets")).toBe(1);
    });

    it("leaves nothing under the ref when the write stops before the rename", async () => {
      store.close();
      const interrupted = await open({ beforeRename: async (temporaryPath) => {
        expect(await readFile(temporaryPath)).toEqual(png(6, 6));
        throw new Error("stopped before the rename");
      } });
      await expect(interrupted.addBytes(png(6, 6))).rejects.toThrow("stopped before the rename");

      expect(await files(join(home, "assets", "sha256"))).toEqual([]);
      expect(await readdir(join(home, "assets", "tmp"))).toEqual([]);
      expect(rows("assets")).toBe(0);

      const retried = await (await open()).addBytes(png(6, 6));
      expect(retried.created).toBe(true);
      expect(await files(join(home, "assets", "sha256"))).toHaveLength(1);
    });

    it("keeps a half-written temporary file out of the refs and removes it once it is stale", async () => {
      const partial = join(home, "assets", "tmp", "crashed.partial");
      await writeFile(partial, png(2, 2).subarray(0, 20));
      expect(await files(join(home, "assets", "sha256"))).toEqual([]);
      const { utimes } = await import("node:fs/promises");
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(partial, old, old);
      await open();
      expect(await readdir(join(home, "assets", "tmp"))).toEqual([]);
    });

    it("writes the row again when a crash left the file without one", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      store.close();
      const database = new Database(join(home, "assets.sqlite"));
      database.prepare("DELETE FROM assets").run();
      database.close();
      const again = await (await open()).addBytes(png(2, 2));
      expect(again.asset.ref).toBe(asset.ref);
      expect(rows("assets")).toBe(1);
    });

    it("writes the file again when the row has no file", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      await rm(store.pathOf(asset.ref));
      await store.addBytes(png(2, 2));
      expect(await readFile(store.pathOf(asset.ref))).toEqual(png(2, 2));
    });
  });

  describe("limits", () => {
    const rejected: Array<[string, () => Buffer, AssetErrorCode]> = [
      ["SVG", () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>'), "svg"],
      ["SVG with an XML prolog", () => Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'), "svg"],
      ["a GIF", () => Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1"), "unsupported-type"],
      ["a text file", () => Buffer.from("not an image"), "unsupported-type"],
      ["an animated PNG", animatedPng, "animated"],
      ["an animated WebP", () => riff(
        webpChunk("VP8X", Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])), webpChunk("ANIM", Buffer.alloc(6)),
      ), "animated"],
      ["a UTF-16 SVG with a byte-order mark", () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf16le")]), "svg"],
      ["a PNG with a second header chunk", () => {
        const still = png(2, 2);
        return Buffer.concat([still.subarray(0, 33), ihdr(9000, 9000), still.subarray(33)]);
      }, "corrupt-image"],
      ["a JPEG with two frame headers", () => {
        const bytes = jpegImage(2, 2);
        const at = bytes.indexOf(Buffer.from([0xff, 0xc0]));
        const frame = bytes.subarray(at, at + 2 + bytes.readUInt16BE(at + 2));
        return Buffer.concat([bytes.subarray(0, at), frame, frame, bytes.subarray(at + frame.length)]);
      }, "corrupt-image"],
      ["a WebP with a canvas header and no image", () => riff(webpChunk("VP8X", Buffer.alloc(10))), "corrupt-image"],
      ["a JPEG cut off before its end", () => jpegImage(2, 2).subarray(0, -2), "corrupt-image"],
      ["a PNG with an oversized palette", () => {
        const still = png(2, 2);
        return Buffer.concat([still.subarray(0, 33), chunk("PLTE", Buffer.alloc(3000)), still.subarray(33)]);
      }, "corrupt-image"],
      ["a PNG with an invalid bit depth", () => {
        const still = png(2, 2);
        return Buffer.concat([still.subarray(0, 8), ihdr(3000, 5000, 0, 255), still.subarray(33)]);
      }, "corrupt-image"],
      ["a PNG with two palette chunks", () => {
        const still = png(2, 2);
        return Buffer.concat([still.subarray(0, 33), chunk("PLTE", Buffer.alloc(3)), chunk("PLTE", Buffer.alloc(3)), still.subarray(33)]);
      }, "corrupt-image"],
      ["a WebP whose canvas and image sizes differ", () => riff(vp8x(1, 1), vp8l(16000, 16000)), "corrupt-image"],
      ["a WebP with an empty image chunk after the canvas header", () => riff(
        webpChunk("VP8X", Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), webpChunk("VP8L", Buffer.alloc(0)),
      ), "corrupt-image"],
      ["a truncated PNG", () => png(4, 4).subarray(0, 40), "corrupt-image"],
      ["a PNG with a damaged chunk", () => { const bytes = png(4, 4); bytes.writeUInt8(bytes.readUInt8(20) ^ 0xff, 20); return bytes; }, "corrupt-image"],
      ["a truncated WebP", () => WEBP_1X1.subarray(0, 20), "corrupt-image"],
    ];

    it.each(rejected)("rejects %s", async (_name, make, code) => {
      expect((await rejection(store.addBytes(make()))).code).toBe(code);
      expect(await files(join(home, "assets", "sha256"))).toEqual([]);
      expect(rows("assets")).toBe(0);
    });

    it("rejects a file over 10 MB with the byte limit named, from bytes and from a path", async () => {
      const big = Buffer.concat([png(2, 2), Buffer.alloc(MAX_ASSET_BYTES)]);
      const error = await rejection(store.addBytes(big));
      expect(error).toMatchObject({ code: "too-large", limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: big.length } });
      const path = join(home, "big.png");
      await writeFile(path, big);
      expect((await rejection(store.addFile(path))).limit?.name).toBe("maxBytes");
      expect((await store.addBytes(Buffer.concat([png(2, 2), Buffer.alloc(MAX_ASSET_BYTES - png(2, 2).length)]))).asset.bytes).toBe(MAX_ASSET_BYTES);
    });

    it("rejects an image over 8000 px on a side with the size limit named", async () => {
      const wide = await rejection(store.addBytes(png(9000, 1)));
      expect(wide).toMatchObject({ code: "dimensions", limit: { name: "maxSide", max: 8000, actual: 9000 } });
      expect((await rejection(store.addBytes(png(1, 8001)))).code).toBe("dimensions");
      expect((await store.addBytes(png(8000, 1))).asset.width).toBe(8000);
    });

    it("reads the size of a JPEG and a WebP from the header for the size limit", async () => {
      const tall = jpegImage(2, 3);
      tall.writeUInt16BE(9000, tall.indexOf(Buffer.from([0xff, 0xc0])) + 5);
      expect((await rejection(store.addBytes(tall))).limit?.name).toBe("maxSide");

      expect((await rejection(store.addBytes(riff(vp8x(9000, 1), vp8l(9000, 1))))).code).toBe("dimensions");
      expect((await rejection(store.addBytes(riff(vp8l(8001, 1))))).code).toBe("dimensions");
    });
  });

  describe("refs", () => {
    it("rejects a ref that is not sha256 and 64 lowercase hex digits", () => {
      for (const ref of ["", "sha256:abc", `sha256:${"A".repeat(64)}`, `../${"a".repeat(64)}`, `sha256:${"a".repeat(64)}/../x`]) {
        expect(() => store.get(ref), ref).toThrow(expect.objectContaining({ code: "invalid-ref" }));
      }
    });

    it("finds no record for a ref that was never added", async () => {
      const ref = `sha256:${"a".repeat(64)}`;
      expect(store.get(ref)).toBeNull();
      expect(() => store.pathOf(ref)).toThrow(expect.objectContaining({ code: "not-found" }));
      expect((await rejection(store.getDiff(ref, ref))).code).toBe("not-found");
    });
  });

  describe("diff masks", () => {
    async function pair(before: Buffer, after: Buffer): Promise<[string, string]> {
      return [(await store.addBytes(before)).asset.ref, (await store.addBytes(after)).asset.ref];
    }

    function patched(width: number, height: number, changed: number): Buffer {
      const image = new PNG({ width, height });
      for (let at = 0; at < image.data.length; at += 4) image.data.set(at / 4 < changed ? [255, 255, 255, 255] : [0, 0, 0, 255], at);
      return PNG.sync.write(image);
    }

    it("marks the changed pixels and scores the change", async () => {
      const [before, after] = await pair(patched(4, 4, 0), patched(4, 4, 4));
      const diff = await store.getDiff(before, after);
      expect(diff).toMatchObject({ width: 4, height: 4, changedPixels: 4, totalPixels: 16, score: 0.25, reused: false });
      const mask = PNG.sync.read(await readFile(diff.maskPath));
      expect([mask.width, mask.height]).toEqual([4, 4]);
      expect([...mask.data.subarray(0, 4)]).toEqual([255, 0, 128, 255]);
      expect([...mask.data.subarray(4 * 4 * 4 - 4)]).toEqual([0, 0, 0, 0]);
    });

    it("boxes the changed areas of a mask, joining changes that are close together", async () => {
      const paint = (points: Array<[number, number]>) => {
        const image = PNG.sync.read(png(100, 60, [0, 0, 0, 255]));
        for (const [x, y] of points) image.data[(y * 100 + x) * 4] = 255;
        return PNG.sync.write(image);
      };
      const areasOf = async (points: Array<[number, number]>) => {
        const [before, after] = await pair(png(100, 60, [0, 0, 0, 255]), paint(points));
        return store.changedAreas(await readFile((await store.getDiff(before, after)).maskPath));
      };
      expect(await areasOf([])).toEqual([]);
      // Two far apart, and one made of a diagonal pair in touching squares. The canvas edges do not wrap.
      expect(await areasOf([[99, 0], [0, 20], [40, 40], [50, 50]])).toEqual([
        { x: 99, y: 0, width: 1, height: 1 }, { x: 0, y: 20, width: 1, height: 1 }, { x: 40, y: 40, width: 11, height: 11 },
      ]);
    });

    it("scores identical images 0 and ignores a difference within the tolerance", async () => {
      const [before, after] = await pair(png(3, 3, [100, 100, 100, 255]), png(3, 3, [104, 96, 100, 255]));
      expect(await store.getDiff(before, after)).toMatchObject({ changedPixels: 0, score: 0 });
    });

    it("counts pixels that only one image covers as changed", async () => {
      const [before, after] = await pair(png(2, 2), png(4, 2));
      expect(await store.getDiff(before, after)).toMatchObject({ width: 4, height: 2, changedPixels: 4, totalPixels: 8, score: 0.5 });
    });

    it("diffs a JPEG against a WebP", async () => {
      const [before, after] = await pair(jpegImage(2, 2), WEBP_1X1);
      const diff = await store.getDiff(before, after);
      expect(diff).toMatchObject({ width: 2, height: 2, totalPixels: 4 });
      expect(diff.changedPixels).toBeGreaterThanOrEqual(3);
    });

    it("computes a pair once and reads the stored result on the second call", async () => {
      const [before, after] = await pair(patched(4, 4, 0), patched(4, 4, 8));
      const first = await store.getDiff(before, after);
      expect(first.reused).toBe(false);
      expect(rows("asset_diffs")).toBe(1);

      // The stored result needs neither image: with both files gone, the second call and a reopened library still answer.
      await rm(store.pathOf(before));
      await rm(store.pathOf(after));
      const second = await store.getDiff(before, after);
      expect(second).toEqual({ ...first, reused: true });
      store.close();
      expect(await (await open()).getDiff(before, after)).toEqual({ ...first, reused: true });
      expect(rows("asset_diffs")).toBe(1);
    });

    it("keeps one row and one mask when the same pair is asked for together", async () => {
      const [before, after] = await pair(patched(4, 4, 0), patched(4, 4, 8));
      const results = await Promise.all(Array.from({ length: 6 }, () => store.getDiff(before, after)));
      expect(new Set(results.map((result) => result.score))).toEqual(new Set([0.5]));
      expect(rows("asset_diffs")).toBe(1);
      expect(await files(join(store.assetsPath, "diffs"))).toHaveLength(1);
      expect(await readdir(join(store.assetsPath, "tmp"))).toEqual([]);
    });

    it("ignores the colour under pixels that are see-through in both images", async () => {
      const [before, after] = await pair(png(3, 3, [255, 0, 0, 0]), png(3, 3, [0, 0, 255, 0]));
      expect(await store.getDiff(before, after)).toMatchObject({ changedPixels: 0, score: 0 });
      const [visibleBefore, visibleAfter] = await pair(png(3, 3, [255, 0, 0, 255]), png(3, 3, [0, 0, 255, 255]));
      expect((await store.getDiff(visibleBefore, visibleAfter)).changedPixels).toBe(9);
    });

    it("diffs a PNG that has bytes after its end chunk", async () => {
      const [before, after] = await pair(Buffer.concat([png(2, 2), Buffer.alloc(64)]), png(2, 2, [200, 0, 0, 255]));
      expect(await store.getDiff(before, after)).toMatchObject({ changedPixels: 4, score: 1 });
    });

    it("stops a PNG that inflates past the size its header gives before the decoder sees it", async () => {
      const bomb = Buffer.concat([PNG_SIGNATURE, ihdr(1, 1, 1), chunk("IDAT", deflateSync(Buffer.alloc(64 * 1024 * 1024))), chunk("IEND", Buffer.alloc(0))]);
      const [before, after] = await pair(bomb, png(1, 1));
      expect((await rejection(store.getDiff(before, after))).code).toBe("corrupt-image");
      const short = Buffer.concat([PNG_SIGNATURE, ihdr(4, 4), chunk("IDAT", deflateSync(Buffer.alloc(3))), chunk("IEND", Buffer.alloc(0))]);
      expect((await rejection(store.getDiff((await store.addBytes(short)).asset.ref, after))).code).toBe("corrupt-image");
    });

    it("computes a pair once when it is asked for together", async () => {
      let writes = 0;
      store.close();
      store = await open({ beforeRename: () => { writes += 1; } });
      const [before, after] = await pair(patched(4, 4, 0), patched(4, 4, 8));
      writes = 0;
      await Promise.all(Array.from({ length: 6 }, () => store.getDiff(before, after)));
      expect(writes).toBe(1);
    });

    it("keeps an image too big to diff but names the pixel limit when asked to diff it", async () => {
      const [before, after] = await pair(png(5000, 1), png(1, 5001));
      expect(MAX_DIFF_PIXELS).toBeLessThan(5000 * 5001);
      const error = await rejection(store.getDiff(before, after));
      expect(error).toMatchObject({ code: "diff-too-large", limit: { name: "maxDiffPixels", max: MAX_DIFF_PIXELS, actual: 25_005_000 } });
      expect(rows("asset_diffs")).toBe(0);
    });
  });

  describe("removing", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const fileOf = (ref: string, extension = "png") => join(home, "assets", "sha256", ref.slice(7, 9), `${ref.slice(7)}.${extension}`);

    async function backdate(ref: string, days: number): Promise<void> {
      const database = new Database(join(home, "assets.sqlite"));
      try {
        database.prepare("UPDATE assets SET created_at = ? WHERE ref = ?").run(new Date(Date.now() - days * DAY).toISOString(), ref);
      } finally {
        database.close();
      }
      const then = new Date(Date.now() - days * DAY);
      await utimes(fileOf(ref), then, then);
    }

    it("starts the age of an image again when the same bytes are added again", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      await backdate(asset.ref, 10);
      expect(Date.now() - (await store.lastAddedAt(asset.ref))!.getTime()).toBeGreaterThan(9 * DAY);
      expect((await store.addBytes(png(2, 2))).created).toBe(false);
      expect(Date.now() - (await store.lastAddedAt(asset.ref))!.getTime()).toBeLessThan(DAY);
      // The record keeps the date of the first add.
      expect(Date.now() - Date.parse(store.get(asset.ref)!.createdAt)).toBeGreaterThan(9 * DAY);
    });

    it("lists images, removes one with its record, diffs and files, and says when there was none", async () => {
      const one = (await store.addBytes(png(2, 2, [1, 1, 1, 255]))).asset;
      const two = (await store.addBytes(png(2, 2, [200, 1, 1, 255]))).asset;
      await store.getDiff(one.ref, two.ref);
      expect(store.list().map(({ ref }) => ref).sort()).toEqual([one.ref, two.ref].sort());
      expect(await store.remove(one.ref)).toBe(true);
      expect(await store.remove(one.ref)).toBe(false);
      expect(store.list()).toEqual([two]);
      expect(rows("asset_diffs")).toBe(0);
      expect(await readdir(join(home, "assets", "sha256", one.ref.slice(7, 9))).catch(() => [])).not.toContain(`${one.ref.slice(7)}.png`);
    });

    it("has no add time for an unknown ref, and does not sweep through a linked sha256 or diffs folder", async () => {
      expect(await store.lastAddedAt(`sha256:${"0".repeat(64)}`)).toBeNull();
      const outside = await mkdtemp(join(tmpdir(), "diffpanel-assets-outside-"));
      try {
        const name = `${"a".repeat(64)}.png`;
        await mkdir(join(outside, "aa"));
        await writeFile(join(outside, "aa", name), "x");
        await utimes(join(outside, "aa", name), new Date(0), new Date(0));
        await rm(join(home, "assets", "sha256"), { recursive: true, force: true });
        await symlink(outside, join(home, "assets", "sha256"));
        expect(await store.removeUnrecordedFiles(new Date())).toEqual([]);
        expect(await readdir(join(outside, "aa"))).toEqual([name]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("sweeps only old regular files that have no record, are not protected and sit where the store puts them", async () => {
      const { asset } = await store.addBytes(png(2, 2));
      const hex = (digit: string) => digit.repeat(64);
      const old = new Date(Date.now() - 10 * DAY);
      const place = async (path: string, mtime = old) => {
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, "x");
        await utimes(path, mtime, mtime);
      };
      const root = join(home, "assets", "sha256");
      await place(join(root, "aa", `${hex("a")}.png`));                 // unrecorded and old: removed
      await place(join(root, "bb", `${hex("b")}.png`));                 // protected: kept
      await place(join(root, "cc", `${hex("c")}.png`), new Date());     // unrecorded but new: kept
      await place(join(root, "dd", `${hex("e")}.png`));                 // in the wrong folder: kept
      await place(join(root, "ee", "notes.txt"));                       // not a name of ours: kept
      const outside = await mkdtemp(join(tmpdir(), "diffpanel-assets-outside-"));
      try {
        await writeFile(join(outside, `${hex("f")}.png`), "x");
        await utimes(join(outside, `${hex("f")}.png`), old, old);
        await symlink(outside, join(root, "ff"));                       // a linked folder: not followed
        await place(join(home, "assets", "diffs", "aa", `${hex("a")}-${hex("b")}.png`)); // a mask with no record, naming a protected ref: removed
        await place(join(home, "assets", "diffs", "aa", `${hex("a")}-${hex("c")}.png`)); // a mask with no record: removed
        expect((await store.removeUnrecordedFiles(new Date(Date.now() - DAY), new Set([`sha256:${hex("b")}`]))).sort()).toEqual([
          `diffs/aa/${hex("a")}-${hex("b")}.png`, `diffs/aa/${hex("a")}-${hex("c")}.png`, `sha256/aa/${hex("a")}.png`,
        ]);
        expect(await readdir(outside)).toEqual([`${hex("f")}.png`]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
      expect(store.get(asset.ref)).not.toBeNull();
      expect(await readdir(join(root, "bb"))).toEqual([`${hex("b")}.png`]);
      expect(await readdir(join(root, "cc"))).toEqual([`${hex("c")}.png`]);
      expect(await readdir(join(root, "dd"))).toEqual([`${hex("e")}.png`]);
      expect(await readdir(join(root, "ee"))).toEqual(["notes.txt"]);
      expect(await readdir(join(home, "assets", "diffs", "aa"))).toEqual([]);
    });
  });
});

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
