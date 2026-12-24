import { mkdir, mkdtemp, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssetStore } from "./index.js";

const image = PNG.sync.write(new PNG({ width: 2, height: 2 }));
const refused = { code: "outside-library" };

describe.skipIf(process.platform === "win32")("a library with a link in it", () => {
  let root: string;
  let home: string;
  let outside: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffpanel-contained-test-"));
    home = join(root, "home");
    outside = join(root, "outside");
    await mkdir(home);
    await mkdir(outside);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(["assets", join("assets", "tmp"), join("assets", "sha256"), join("assets", "diffs")])(
    "is not opened when %s leads out, and nothing outside changes", async (folder) => {
      const stale = join(outside, "old.partial");
      await writeFile(stale, "private");
      await utimes(stale, new Date(0), new Date(0));
      await mkdir(join(home, folder, ".."), { recursive: true });
      await symlink(outside, join(home, folder));
      await expect(AssetStore.open(home)).rejects.toMatchObject(refused);
      expect(await readdir(outside)).toEqual(["old.partial"]);
      expect(await readdir(home)).not.toContain("assets.sqlite");
    });

  it.each(["assets.sqlite", "assets.sqlite-wal", "assets.sqlite-shm"])("is not opened when %s leads out", async (file) => {
    const target = join(outside, "other.db");
    await writeFile(target, "");
    await symlink(target, join(home, file));
    await expect(AssetStore.open(home)).rejects.toMatchObject(refused);
    expect(await readdir(outside)).toEqual(["other.db"]);
    expect(await readdir(home)).toEqual([file]);
  });

  it.each([
    ["to nothing", () => join(outside, "missing")],
    ["to itself", () => join(home, "assets")],
  ])("is not opened when assets links %s", async (_name, target) => {
    await symlink(target(), join(home, "assets"));
    await expect(AssetStore.open(home)).rejects.toMatchObject(refused);
    expect(await readdir(outside)).toEqual([]);
  });

  it("takes no write into a bucket that leads out", async () => {
    const store = await AssetStore.open(home);
    try {
      const { asset } = await store.addBytes(image);
      const bucket = join(store.pathOf(asset.ref), "..");
      await rm(bucket, { recursive: true, force: true });
      await symlink(outside, bucket);
      await expect(store.addBytes(image)).rejects.toMatchObject(refused);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("keeps an image and its records when its bucket leads out and it is removed or added again", async () => {
    const store = await AssetStore.open(home);
    try {
      const { asset } = await store.addBytes(image);
      const bucket = join(store.pathOf(asset.ref), "..");
      await rename(bucket, join(outside, "bucket"));
      await symlink(join(outside, "bucket"), bucket);
      const file = store.pathOf(asset.ref);
      await utimes(file, new Date(0), new Date(0));
      await expect(store.remove(asset.ref)).rejects.toMatchObject(refused);
      await expect(store.addBytes(image)).rejects.toMatchObject(refused);
      expect(store.get(asset.ref)).not.toBeNull();
      expect((await stat(file)).mtimeMs).toBe(0);
    } finally {
      store.close();
    }
  });

  it("sets no time on a file outside through a linked image", async () => {
    const store = await AssetStore.open(home);
    try {
      const { asset } = await store.addBytes(image);
      const file = store.pathOf(asset.ref);
      const target = join(outside, "image.png");
      await rename(file, target);
      await symlink(target, file);
      await utimes(target, new Date(0), new Date(0));
      await expect(store.addBytes(image)).rejects.toMatchObject(refused);
      expect((await stat(target)).mtimeMs).toBe(0);
    } finally {
      store.close();
    }
  });

  it("is not opened when assets links to something under a file", async () => {
    await writeFile(join(outside, "file"), "");
    await symlink(join(outside, "file", "child"), join(home, "assets"));
    await expect(AssetStore.open(home)).rejects.toMatchObject(refused);
  });

  // Only Linux keeps a name that is not UTF-8.
  it.skipIf(process.platform !== "linux")("is not opened when the home's real name is not UTF-8", async () => {
    const real = Buffer.concat([Buffer.from(`${outside}/`), Buffer.from([0xff])]);
    await mkdir(real);
    const linked = join(root, "linked-home");
    await symlink(real, linked);
    await expect(AssetStore.open(linked)).rejects.toMatchObject(refused);
    expect(await readdir(outside)).toHaveLength(1);
  });

  it("works when a folder is moved elsewhere inside the library", async () => {
    await mkdir(join(home, "moved"));
    await symlink(join(home, "moved"), join(home, "assets"));
    const store = await AssetStore.open(home);
    try {
      expect((await store.addBytes(image)).created).toBe(true);
      expect(await readdir(join(home, "moved"))).toContain("sha256");
    } finally {
      store.close();
    }
  });
});
