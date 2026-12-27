import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  home = realpathSync(mkdtempSync(join(tmpdir(), "diffpanel-compare-")));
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

// Windows has no comparison: Node cannot say there which file is open.
describe.skipIf(process.platform === "win32")("comparing two stored images for the editor", () => {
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

describe.skipIf(process.platform === "win32")("an image that changed after its path was checked", () => {
  const image = png(() => [1, 2, 3, 255]);
  let folder: string;
  let path: string;

  beforeEach(() => {
    folder = mkdtempSync(join(home, "library-"));
    path = join(folder, "ab", `${createHash("sha256").update(image).digest("hex")}.png`);
    mkdirSync(dirname(path));
    writeFileSync(path, image);
    expect(compareFiles(path, path).changedPixels).toBe(0);
  });

  it("is not read through a link in its place", () => {
    renameSync(path, join(home, "outside.png"));
    symlinkSync(join(home, "outside.png"), path);
    expect(() => compareFiles(path, path)).toThrow("no longer the image file");
  });

  it("is not read through a linked folder", () => {
    renameSync(dirname(path), join(folder, "elsewhere"));
    symlinkSync(join(folder, "elsewhere"), dirname(path));
    expect(() => compareFiles(path, path)).toThrow("no longer the image file");
  });

  it("is not read from a pipe in its place", () => {
    const source = join(folder, "source.png");
    renameSync(path, source);
    execFileSync("mkfifo", [path]);
    // Writes the image twice, so that reading the pipe would succeed instead of waiting forever.
    const writer = spawn("sh", ["-c", 'cat "$1" > "$2"; sleep 0.2; cat "$1" > "$2"', "sh", source, path], { stdio: "ignore" });
    try {
      expect(() => compareFiles(path, path)).toThrow("no longer the image file");
    } finally {
      writer.kill("SIGKILL");
    }
  });

  it("is refused by its size before it is read", () => {
    truncateSync(path, 3 * 1024 ** 3);
    expect(() => compareFiles(path, path)).toThrow("the limit is");
  });
});
