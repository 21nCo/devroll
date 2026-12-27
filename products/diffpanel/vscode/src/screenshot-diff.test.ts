import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AssetStore } from "../../storage/src/assets/asset-store.js";
import { compareFiles } from "./screenshot-diff.js";

const requireFromStorage = createRequire(new URL("../../storage/package.json", import.meta.url));
const { PNG } = requireFromStorage("pngjs") as {
  PNG: { new (size: { width: number; height: number }): { data: Buffer }; sync: { write(image: { data: Buffer }): Buffer } };
};
const jpeg = requireFromStorage("jpeg-js") as {
  encode(image: { width: number; height: number; data: Buffer }, quality: number): { data: Uint8Array };
};

const WIDTH = 40;
const HEIGHT = 30;
type Pixel = [red: number, green: number, blue: number, alpha: number];

let home: string;
let store: AssetStore;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "diffpanel-compare-"));
  store = await AssetStore.open(home);
});

afterAll(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

function pixels(at: (x: number, y: number) => Pixel): Buffer {
  return Buffer.from(Array.from({ length: WIDTH * HEIGHT }, (_, index) => at(index % WIDTH, Math.floor(index / WIDTH))).flat());
}

function png(at: (x: number, y: number) => Pixel): Buffer {
  const image = new PNG({ width: WIDTH, height: HEIGHT });
  image.data = pixels(at);
  return PNG.sync.write(image);
}

/** The editor's comparison of a pair, after checking it against what the library stores for the same pair. */
async function compared(beforeBytes: Buffer, afterBytes: Buffer) {
  const { asset: before } = await store.addBytes(beforeBytes);
  const { asset: after } = await store.addBytes(afterBytes);
  const editor = compareFiles(store.pathOf(before.ref), store.pathOf(after.ref));
  const { maskPath, width, height, changedPixels, totalPixels } = await store.getDiff(before.ref, after.ref);
  const mask = readFileSync(maskPath);
  expect(editor).toMatchObject({ width, height, changedPixels, totalPixels, areas: store.changedAreas(mask) });
  expect(Buffer.from(editor.mask).equals(mask)).toBe(true);
  return editor;
}

describe("comparing two stored images for the editor", () => {
  it("counts a colour change in nearly see-through pixels, as the library does", async () => {
    // At this alpha a canvas keeps no difference between these reds.
    const diff = await compared(png(() => [0, 0, 0, 9]), png((x) => [x < 20 ? 9 : 0, 0, 0, 9]));
    expect(diff.changedPixels).toBe(20 * HEIGHT);
    expect(diff.areas).toEqual([{ x: 0, y: 0, width: 20, height: HEIGHT }]);
  });

  it("agrees with the library on a JPEG", async () => {
    const encode = (red: number) => Buffer.from(jpeg.encode({ width: WIDTH, height: HEIGHT, data: pixels((x, y) => [x < 16 ? red : 40, y * 8, x * 6, 255]) }, 80).data);
    expect((await compared(encode(40), encode(200))).changedPixels).toBeGreaterThan(0);
  });

  it("agrees with the library on a WebP, also against another size", async () => {
    // One white pixel, lossless.
    const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TBAAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
    const diff = await compared(webp, png(() => [255, 255, 255, 255]));
    expect(diff.beforeSize).toEqual({ width: 1, height: 1 });
    expect(diff.changedPixels).toBeGreaterThanOrEqual(WIDTH * HEIGHT - 1);
  });

  it("refuses a file that is not an image", () => {
    expect(() => compareFiles(join(home, "assets.sqlite"), join(home, "assets.sqlite"))).toThrow();
  });
});
