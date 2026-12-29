import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { crc32 } from "node:zlib";
import { AssetStore } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { librarySource } from "../export/screenshots.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { startReviewDaemon } from "./index.js";

const UNKNOWN = `sha256:${"0".repeat(64)}`;
const IMMUTABLE = "private, max-age=31536000, immutable";
// A 1x1 lossless WebP, so a type other than PNG is served from its record.
const WEBP = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");

describe("library image routes", () => {
  let home: string;
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let store: AssetStore;
  let before: string;
  let after: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-assets-route-test-"));
    daemon = await startReviewDaemon({ home, port: 0, assets: join(home, "web") });
    store = await AssetStore.open(home);
    // The third image is far enough from the first to pass the diff tolerance.
    before = (await store.addBytes(TINY_PNGS[0]!)).asset.ref;
    after = (await store.addBytes(TINY_PNGS[2]!)).asset.ref;
  });

  afterEach(async () => {
    store?.close();
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  const get = (path: string, headers: Record<string, string> = { authorization: `Bearer ${daemon.info.token}` }) =>
    fetch(`${daemon.url}${path}`, { headers, signal: AbortSignal.timeout(8_000) });
  const pair = (path: string, first = before, second = after) => get(`${path}?before=${first}&after=${second}`);

  /** Sends the path as written; fetch would resolve its dot segments first. */
  function rawStatus(path: string): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        host: daemon.info.host, port: daemon.info.port, path, headers: { authorization: `Bearer ${daemon.info.token}` },
        signal: AbortSignal.timeout(8_000),
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      });
      request.once("error", reject);
      request.end();
    });
  }

  it("serves an added image with its bytes, its stored type and an immutable cache", async () => {
    const webp = (await store.addBytes(WEBP)).asset.ref;
    for (const [ref, type, bytes] of [[before, "image/png", TINY_PNGS[0]!], [webp, "image/webp", WEBP]] as const) {
      for (const path of [ref, encodeURIComponent(ref)]) {
        const response = await get(`/api/assets/${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(type);
        expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
        expect(response.headers.get("vary")).toBe("Origin, Authorization, Sec-Fetch-Site");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      }
    }
  });

  it("serves the review app's own origin and refuses a caller without the token", async () => {
    expect((await get(`/api/assets/${before}`, { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await get(`/api/assets/${before}`, {})).status).toBe(401);
    expect((await get(`/api/assets/diff?before=${before}&after=${after}`, {})).status).toBe(401);
  });

  it("answers an unknown ref with an uncached 404", async () => {
    const response = await get(`/api/assets/${UNKNOWN}`);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["a bare hash", "0".repeat(64), 400],
    ["uppercase hex", `sha256:${"A".repeat(64)}`, 400],
    ["a short hash", "sha256:00", 400],
    ["a file name", `${UNKNOWN}.png`, 400],
    ["bad percent encoding", "sha256:%zz", 400],
    ["an encoded slash", "..%2fassets.sqlite", 400],
    ["encoded dots and slashes", "%2e%2e%2f%2e%2e%2fassets.sqlite", 400],
    ["an encoded backslash", "..%5cassets.sqlite", 400],
    ["dot segments", "../../assets.sqlite", 404],
    ["a nested path", `sha256/00/${"0".repeat(64)}.png`, 404],
  ])("refuses %s", async (_name, path, status) => {
    expect(await rawStatus(`/api/assets/${path}`)).toBe(status);
  });

  it("serves the mask, score and changed areas of a stored pair", async () => {
    const mask = await pair("/api/assets/diff");
    expect(mask.status).toBe(200);
    expect(mask.headers.get("content-type")).toBe("image/png");
    expect(mask.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(Buffer.from(await mask.arrayBuffer()).subarray(1, 4).toString()).toBe("PNG");
    expect((await store.getDiff(before, after)).reused).toBe(true);

    const changed = await pair("/api/assets/diff.json");
    expect(changed.status).toBe(200);
    expect(changed.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(await changed.json()).toEqual({
      beforeRef: before, afterRef: after, beforeSize: { width: 1, height: 1 }, afterSize: { width: 1, height: 1 },
      width: 1, height: 1, changedPixels: 1, totalPixels: 1, score: 1,
      areas: [{ x: 0, y: 0, width: 1, height: 1 }],
    });
    expect(await (await pair("/api/assets/diff.json", before, before)).json()).toMatchObject({ score: 0, areas: [] });
  });

  it("still serves comparison JSON with a storage build that has no worker method", async () => {
    const prototype = AssetStore.prototype;
    const method = Object.getOwnPropertyDescriptor(prototype, "findChangedAreas")!;
    Object.defineProperty(prototype, "findChangedAreas", { ...method, value: undefined });
    try {
      const response = await pair("/api/assets/diff.json");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ areas: [{ x: 0, y: 0, width: 1, height: 1 }] });
    } finally {
      Object.defineProperty(prototype, "findChangedAreas", method);
    }
  });

  it.each(["/api/assets/diff", "/api/assets/diff.json"])("refuses an unknown or malformed pair at %s", async (path) => {
    expect((await pair(path, before, UNKNOWN)).status).toBe(404);
    expect((await pair(path, UNKNOWN, after)).status).toBe(404);
    expect((await pair(path, before, "../assets.sqlite")).status).toBe(400);
    expect((await get(`${path}?before=${before}`)).status).toBe(400);
  });

  it("answers 422 for a stored pair that cannot be compared", async () => {
    // The same small file with a header that says 8000 x 8000: the store keeps it but does not diff it.
    const large = Buffer.from(WEBP);
    large.writeUInt32LE(7999 | (7999 << 14), 21);
    const { ref } = (await store.addBytes(large)).asset;
    const response = await pair("/api/assets/diff.json", ref, after);
    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "diff_too_large" } });
  });

  it("compares a pair in worker threads, so other requests are answered meanwhile", async () => {
    const started: Promise<unknown>[] = [];
    const onWorker = (worker: Worker) => started.push(new Promise((resolve) => worker.once("exit", resolve)));
    process.on("worker", onWorker);
    try {
      expect(await (await pair("/api/assets/diff.json")).json()).toMatchObject({ changedPixels: 1, areas: [{ x: 0, y: 0, width: 1, height: 1 }] });
      // One compares the images, one finds the boxes. A stored pair needs the boxes only.
      expect(started).toHaveLength(2);
      expect(await (await pair("/api/assets/diff.json")).json()).toMatchObject({ changedPixels: 1 });
      expect(started).toHaveLength(3);
      await Promise.all(started);
    } finally {
      process.off("worker", onWorker);
    }
  });

  it("reads a queued comparison's images only after the first worker finishes", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = store.getDiff(before, after, async (path) => {
      await held;
      return readFile(path);
    });
    const reads: string[] = [];
    const second = store.getDiff(after, before, (path) => {
      reads.push(path);
      return readFile(path);
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(reads).toEqual([]);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(reads).toEqual([store.pathOf(after), store.pathOf(before)]);
  });

  it.each([{ flags: ["--input-type=module"] }, { flags: ["--input_type", "module"] }])(
    "compares an uncached pair from a Node caller using $flags", ({ flags }) => {
      const result = execFileSync(process.execPath, [...flags, "-e", `
        import { AssetStore } from "@diffpanel/storage";
        const [home, before, after] = process.argv.slice(1);
        const store = await AssetStore.open(home);
        try {
          console.log((await store.getDiff(before, after)).changedPixels);
        } finally {
          store.close();
        }
      `, home, before, after], { encoding: "utf8", timeout: 8_000 });
      expect(result.trim()).toBe("1");
    },
  );

  it("answers 422 with the reason when a worker finds damaged pixel data", async () => {
    // The same small PNG with a header that says 100 x 100, which its pixel data does not fill.
    const damaged = Buffer.from(TINY_PNGS[0]!);
    damaged.writeUInt32BE(100, 16);
    damaged.writeUInt32BE(100, 20);
    damaged.writeUInt32BE(crc32(damaged.subarray(12, 29)), 29);
    const { ref } = (await store.addBytes(damaged)).asset;
    const response = await pair("/api/assets/diff.json", ref, after);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "corrupt_image" } });
    // The next pair is still compared.
    expect((await pair("/api/assets/diff.json")).status).toBe(200);
  });

  it("scans a stored mask in a worker for exports and skips the scan when serving just the mask", async () => {
    const { maskPath } = await store.getDiff(before, after);
    const bytes = await readFile(maskPath);
    const source = await librarySource(home);
    const started: Promise<unknown>[] = [];
    const onWorker = (worker: Worker) => started.push(new Promise((resolve) => worker.once("exit", resolve)));
    process.on("worker", onWorker);
    try {
      const mask = await pair("/api/assets/diff");
      expect(Buffer.from(await mask.arrayBuffer())).toEqual(bytes);
      expect(started).toHaveLength(0);

      expect(await source.diff(before, after)).toMatchObject({
        mask: bytes,
        diff: { changedPixels: 1, areas: [{ x: 0, y: 0, width: 1, height: 1 }] },
      });
      expect(started).toHaveLength(1);
    } finally {
      process.off("worker", onWorker);
      source.close();
      await Promise.all(started);
    }
  });

  it("answers 404 when the file of a record is gone", async () => {
    await rm(store.pathOf(before));
    expect((await get(`/api/assets/${before}`)).status).toBe(404);
    expect((await pair("/api/assets/diff")).status).toBe(404);
  });

  it("answers 404 for a diff left behind by an image that was removed", async () => {
    const racing = await AssetStore.open(home, { beforeRename: async () => { await store.remove(after); } });
    try {
      await racing.getDiff(before, after);
    } finally {
      racing.close();
    }
    expect((await pair("/api/assets/diff")).status).toBe(404);
    expect((await pair("/api/assets/diff.json")).status).toBe(404);
  });

  it("does not follow a link out of the assets folder", async () => {
    const outside = join(home, "outside.png");
    await writeFile(outside, "private");
    const file = store.pathOf(before);
    await rename(file, `${file}.moved`);
    await symlink(outside, file);
    expect((await get(`/api/assets/${before}`)).status).toBe(404);
  });

  it.each(["before", "after"])("computes no diff from a %s image that links out of the assets folder", async (side) => {
    const outside = join(home, "outside.png");
    await writeFile(outside, TINY_PNGS[0]!);
    const file = store.pathOf(side === "before" ? before : after);
    await rm(file);
    await symlink(outside, file);
    expect((await pair("/api/assets/diff")).status).toBe(404);
    expect((await pair("/api/assets/diff.json")).status).toBe(404);
    expect(await readdir(join(store.assetsPath, "diffs")).catch(() => [])).toEqual([]);
  });

  it.each([
    ["the diffs folder", () => "diffs"],
    ["a diff bucket", () => join("diffs", before.slice("sha256:".length, "sha256:".length + 2))],
    ["the tmp folder", () => "tmp"],
  ])("writes no mask through %s that links out of the assets folder", async (_name, folder) => {
    const outside = join(home, "outside");
    await mkdir(outside);
    const link = join(store.assetsPath, folder());
    await rm(link, { recursive: true, force: true });
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(outside, link);
    expect((await pair("/api/assets/diff")).status).toBe(404);
    expect(await readdir(outside)).toEqual([]);
  });

  it("writes no mask through a linked bucket that holds a link back into the library", async () => {
    const hex = (ref: string) => ref.slice("sha256:".length);
    const outside = join(home, "outside");
    await mkdir(outside);
    const inside = join(store.assetsPath, "earlier.png");
    await writeFile(inside, TINY_PNGS[0]!);
    const name = `${hex(before)}-${hex(after)}.png`;
    await symlink(inside, join(outside, name));
    await mkdir(join(store.assetsPath, "diffs"), { recursive: true });
    await symlink(outside, join(store.assetsPath, "diffs", hex(before).slice(0, 2)));
    expect((await pair("/api/assets/diff")).status).toBe(404);
    expect(await readFile(join(outside, name))).toEqual(TINY_PNGS[0]);
    expect((await lstat(join(outside, name))).isSymbolicLink()).toBe(true);
  });

  it("removes no file through a tmp folder that links out of the assets folder", async () => {
    const outside = join(home, "outside");
    await mkdir(outside);
    const old = join(outside, "old.partial");
    await writeFile(old, "private");
    await utimes(old, new Date(0), new Date(0));
    await rm(join(store.assetsPath, "tmp"), { recursive: true, force: true });
    await symlink(outside, join(store.assetsPath, "tmp"));
    expect((await get(`/api/assets/${before}`)).status).toBe(200);
    expect((await get(`/api/assets/${UNKNOWN}`)).status).toBe(404);
    expect(await readdir(outside)).toEqual(["old.partial"]);
  });

  it.skipIf(process.platform === "win32")("answers 404 for a pipe in place of an image", async () => {
    const file = store.pathOf(before);
    await rm(file);
    execFileSync("mkfifo", [file]);
    expect((await get(`/api/assets/${before}`)).status).toBe(404);
    expect((await pair("/api/assets/diff")).status).toBe(404);
  });

  it("answers 404 for an image that links to itself", async () => {
    const file = store.pathOf(before);
    await rm(file);
    await symlink(file, file);
    expect((await get(`/api/assets/${before}`)).status).toBe(404);
    expect((await pair("/api/assets/diff")).status).toBe(404);
  });

  it.each([
    ["assets folder", "assets"],
    ["database", "assets.sqlite"],
  ])("answers 404, and creates nothing outside, when the %s leads out of the library", async (_name, linked) => {
    const outside = await mkdtemp(join(tmpdir(), "diffpanel-assets-outside-"));
    try {
      store.close();
      const target = join(outside, linked);
      await rename(join(home, linked), target);
      await symlink(target, join(home, linked));
      await rm(join(home, "assets", "tmp"), { recursive: true, force: true });
      const names = await readdir(outside, { recursive: true });
      expect((await get(`/api/assets/${before}`)).status).toBe(404);
      expect((await pair("/api/assets/diff")).status).toBe(404);
      expect((await pair("/api/assets/diff.json")).status).toBe(404);
      expect((await readdir(outside, { recursive: true })).sort()).toEqual(names.sort());
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("removes only its own staging files when it cleans up a library that was moved", async () => {
    const moved = join(home, "moved");
    store.close();
    await rename(join(home, "assets"), moved);
    await symlink(moved, join(home, "assets"));
    const kept = join(moved, "tmp", "notes.txt");
    const staged = join(moved, "tmp", "crashed.partial");
    for (const path of [kept, staged]) {
      await writeFile(path, "private");
      await utimes(path, new Date(0), new Date(0));
    }
    store = await AssetStore.open(home);
    expect(await readdir(join(moved, "tmp"))).toEqual(["notes.txt"]);
  });
});
