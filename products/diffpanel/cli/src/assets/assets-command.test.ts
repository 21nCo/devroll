import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { isDecisionItem } from "diffpanel";
import { AssetStore, MAX_ASSET_BYTES, type AssetRecord } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mondayBundle } from "../export/fixture.js";
import { runAssetsAdd, runAssetsGc, runAssetsList, runAssetsShow, type AssetsDependencies } from "./assets-command.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function chunk(name: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** A 1 x 1 PNG of one colour, so each colour is a different image. */
function png(red: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([0, red, 20, 30]))), chunk("IEND", Buffer.alloc(0)),
  ]);
}

let home: string;
let folder: string;
const dependencies = (extra: Partial<AssetsDependencies> = {}): AssetsDependencies => ({ home, ...extra });

async function file(name: string, bytes: Buffer): Promise<string> {
  const path = join(folder, name);
  await writeFile(path, bytes);
  return path;
}

async function addOne(red: number): Promise<AssetRecord> {
  const { stdout } = await runAssetsAdd([await file(`image-${red}.png`, png(red))], { json: true }, dependencies());
  return (JSON.parse(stdout) as { added: Array<{ asset: AssetRecord }> }).added[0]!.asset;
}

const later = (days: number) => ({ now: () => new Date(Date.now() + days * DAY_MS) });
const storedFiles = async () => {
  const root = join(home, "assets", "sha256");
  return (await Promise.all((await readdir(root)).map((name) => readdir(join(root, name))))).flat();
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-assets-home-"));
  folder = await realpath(await mkdtemp(join(tmpdir(), "diffpanel-assets-files-")));
});

afterEach(async () => {
  await Promise.all([home, folder].map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("diffpanel assets add", () => {
  it("prints one ref when the same file is added twice, in one run or two", async () => {
    const path = await file("one.png", png(1));
    const copy = await file("copy.png", png(1));
    const first = await runAssetsAdd([path, copy], {}, dependencies());
    const second = await runAssetsAdd([path], {}, dependencies());
    expect(first.failed).toBe(false);
    expect(first.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(second.stdout).toBe(first.stdout);
    expect(await storedFiles()).toHaveLength(1);
  });

  it("prints JSON in the record shape the store returns, and says which add stored the image", async () => {
    const path = await file("one.png", png(1));
    const first = JSON.parse((await runAssetsAdd([path], { json: true }, dependencies())).stdout);
    const second = JSON.parse((await runAssetsAdd([path], { json: true }, dependencies())).stdout);
    expect(first).toEqual({
      added: [{ path, created: true, asset: { ref: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), type: "image/png", bytes: png(1).length, width: 1, height: 1, createdAt: expect.any(String) } }],
      failed: [],
    });
    expect(second.added[0]).toMatchObject({ created: false, asset: first.added[0].asset });
  });

  it("fails for an invalid file, names the limit, and still adds the other files", async () => {
    const good = await file("good.png", png(1));
    const oversize = await file("big.png", Buffer.alloc(MAX_ASSET_BYTES + 1));
    const svg = await file("logo.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    const text = await runAssetsAdd([oversize, good, svg], {}, dependencies());
    expect(text.failed).toBe(true);
    expect(text.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(text.stderr).toContain(`diffpanel: ${oversize}: The file is ${MAX_ASSET_BYTES + 1} bytes; the limit is ${MAX_ASSET_BYTES} bytes.`);
    expect(text.stderr).toContain(`${svg}: SVG is not kept`);

    const json = JSON.parse((await runAssetsAdd([oversize], { json: true }, dependencies())).stdout);
    expect(json.added).toEqual([]);
    expect(json.failed).toEqual([{
      path: oversize,
      error: { code: "too-large", message: expect.stringContaining("the limit is"), limit: { name: "maxBytes", max: MAX_ASSET_BYTES, actual: MAX_ASSET_BYTES + 1 } },
    }]);
  });

  it("reads the file the system opens for a path through a link and ..", async () => {
    const real = await mkdtemp(join(tmpdir(), "diffpanel-assets-real-"));
    try {
      await mkdir(join(real, "inner"));
      await writeFile(join(real, "shot.png"), png(1));
      await writeFile(join(folder, "shot.png"), png(2));
      await symlink(join(real, "inner"), join(folder, "link"));
      const { stdout } = await runAssetsAdd([`${folder}/link/../shot.png`], { json: true }, dependencies());
      expect(JSON.parse(stdout).added[0].asset.ref).toBe(`sha256:${createHash("sha256").update(png(1)).digest("hex")}`);
      expect(JSON.parse(stdout).added[0].path).toBe(await realpath(join(real, "shot.png")));
    } finally {
      await rm(real, { recursive: true, force: true });
    }
  });

  it("does not add a different file when the path goes through a missing folder and ..", async () => {
    const here = process.cwd();
    await writeFile(join(here, "diffpanel-assets-probe.png"), png(1));
    try {
      const result = await runAssetsAdd(["missing-folder/../diffpanel-assets-probe.png"], { json: true }, dependencies());
      expect(result.failed).toBe(true);
      expect(JSON.parse(result.stdout).added).toEqual([]);
    } finally {
      await rm(join(here, "diffpanel-assets-probe.png"), { force: true });
    }
  });

  it("fails for a file that is not there", async () => {
    const result = await runAssetsAdd([join(folder, "missing.png")], { json: true }, dependencies());
    expect(result.failed).toBe(true);
    expect(JSON.parse(result.stdout).failed[0].error.code).toBe("ENOENT");
  });
});

describe("diffpanel assets ls and show", () => {
  it("lists the images as text lines and as JSON, oldest first", async () => {
    expect((await runAssetsList({}, dependencies())).stdout).toBe("");
    expect(JSON.parse((await runAssetsList({ json: true }, dependencies())).stdout)).toEqual([]);
    const one = await addOne(1);
    const two = await addOne(2);
    const text = (await runAssetsList({}, dependencies())).stdout.trimEnd().split("\n");
    expect(text).toHaveLength(2);
    expect(text.map((row) => row.split("\t")[0]).sort()).toEqual([one.ref, two.ref].sort());
    expect(text[0]!.split("\t").slice(1, 4)).toEqual(["image/png", "1x1", `${png(1).length} bytes`]);
    expect(JSON.parse((await runAssetsList({ json: true }, dependencies())).stdout)).toEqual(expect.arrayContaining([one, two]));
  });

  it("shows one image as text and as JSON, and fails for an unknown or malformed ref", async () => {
    const asset = await addOne(1);
    expect(JSON.parse((await runAssetsShow(asset.ref, { json: true }, dependencies())).stdout)).toEqual(asset);
    const text = (await runAssetsShow(asset.ref, {}, dependencies())).stdout;
    expect(text).toContain(`ref: ${asset.ref}\n`);
    expect(text).toContain("size: 1x1\n");
    expect(text).toContain(`path: ${join(await realHome(), "assets", "sha256", asset.ref.slice(7, 9), `${asset.ref.slice(7)}.png`)}\n`);
    await expect(runAssetsShow(`sha256:${"0".repeat(64)}`, {}, dependencies())).rejects.toThrow("No stored image has the ref");
    await expect(runAssetsShow("nope", {}, dependencies())).rejects.toThrow("Expected an image ref");
  });
});

async function realHome(): Promise<string> {
  const store = await AssetStore.open(home);
  try {
    return store.home;
  } finally {
    store.close();
  }
}

describe("diffpanel assets gc", () => {
  it("removes old images no review names, and keeps referenced and young ones", async () => {
    const old = await addOne(1);
    const referenced = await addOne(2);
    const result = await runAssetsGc({ json: true }, dependencies({ ...later(8), referencedRefs: async () => new Set([referenced.ref]) }));
    expect(JSON.parse(result.stdout)).toEqual({ removed: [old], removedFiles: [], kept: 1 });
    expect(JSON.parse((await runAssetsList({ json: true }, dependencies())).stdout)).toEqual([referenced]);
    expect(await storedFiles()).toEqual([`${referenced.ref.slice(7)}.png`]);

    const young = await addOne(3);
    const none = await runAssetsGc({}, dependencies({ ...later(6), referencedRefs: async () => new Set() }));
    expect(none.stdout).toBe("Removed 0 images and 0 leftover files; kept 2.\n");
    expect((await storedFiles()).sort()).toEqual([referenced, young].map(({ ref }) => `${ref.slice(7)}.png`).sort());
  });

  it("keeps an image a published review names, including in an older revision", async () => {
    const named = await addOne(1);
    const unnamed = await addOne(2);
    const request = await mondayBundle();
    const decision = request.items.find(isDecisionItem)!;
    const shots = { type: "screenshots", id: "shots", title: "Before and after", for: { items: [decision.id] }, shots: [{
      id: "one", label: "One", viewport: { width: 1, height: 1 }, theme: "light", before: named.ref, after: null,
    }] };
    const reviews = await ReviewStore.open(home);
    try {
      await reviews.publish({ ...request, items: request.items.map((item) => item === decision ? { ...decision, evidence: [...(decision.evidence ?? []), shots] } : item) });
      await reviews.publish({ ...request, revision: 2 });
    } finally {
      await reviews.close();
    }
    const result = JSON.parse((await runAssetsGc({ json: true }, dependencies(later(8)))).stdout);
    expect(result).toMatchObject({ removed: [unnamed], kept: 1 });
  });

  it("keeps an image that only a review file written by diffpanel publish names", async () => {
    const named = await addOne(1);
    const unnamed = await addOne(2);
    await mkdir(join(home, "runs", "run-1"), { recursive: true });
    await writeFile(join(home, "runs", "run-1", "review.json"), JSON.stringify({ chapters: [{ visuals: [{ shots: [{ before: named.ref }] }] }] }));
    await mkdir(join(home, "runs", "run-2"));
    const result = JSON.parse((await runAssetsGc({ json: true }, dependencies(later(8)))).stdout);
    expect(result).toMatchObject({ removed: [unnamed], kept: 1 });
  });

  it("removes nothing when a review file written by diffpanel publish is damaged", async () => {
    await addOne(1);
    await mkdir(join(home, "runs", "run-1"), { recursive: true });
    await writeFile(join(home, "runs", "run-1", "review.json"), '{"chapters": [{"visuals": ');
    await expect(runAssetsGc({}, dependencies(later(8)))).rejects.toThrow("is not valid JSON");
    expect(await storedFiles()).toHaveLength(1);
  });

  it("removes nothing when a published review file holds bytes that are not UTF-8", async () => {
    const named = await addOne(1);
    await mkdir(join(home, "runs", "run-1"), { recursive: true });
    await writeFile(join(home, "runs", "run-1", "review.json"), Buffer.concat([Buffer.from(`{"before":"${named.ref.slice(0, 20)}`), Buffer.from([0xff]), Buffer.from(`${named.ref.slice(21)}"}`)]));
    await expect(runAssetsGc({}, dependencies(later(8)))).rejects.toThrow("is not valid JSON");
    expect(await storedFiles()).toHaveLength(1);
  });

  it("keeps the file of a referenced image whose record is missing", async () => {
    const named = await addOne(1);
    const store = await AssetStore.open(home);
    try {
      await store.remove(named.ref);
      await writeFile(join(store.assetsPath, "sha256", named.ref.slice(7, 9), `${named.ref.slice(7)}.png`), png(1));
    } finally {
      store.close();
    }
    const result = JSON.parse((await runAssetsGc({ json: true }, dependencies({ ...later(8), referencedRefs: async () => new Set([named.ref]) }))).stdout);
    expect(result.removedFiles).toEqual([]);
    expect(await storedFiles()).toHaveLength(1);
  });

  it("removes nothing when the reviews cannot be read", async () => {
    await addOne(1);
    await expect(runAssetsGc({}, dependencies({ ...later(8), referencedRefs: async () => { throw new Error("reviews unreadable"); } }))).rejects.toThrow("reviews unreadable");
    expect(await storedFiles()).toHaveLength(1);
  });

  it("removes the stored diffs of an image it removes", async () => {
    const before = await addOne(1);
    const after = await addOne(2);
    const store = await AssetStore.open(home);
    try {
      await store.getDiff(before.ref, after.ref);
    } finally {
      store.close();
    }
    const diffs = join(home, "assets", "diffs");
    expect((await readdir(diffs)).length).toBe(1);
    await runAssetsGc({}, dependencies({ ...later(8), referencedRefs: async () => new Set() }));
    expect((await Promise.all((await readdir(diffs)).map((name) => readdir(join(diffs, name))))).flat()).toEqual([]);
  });

  it("leaves a state the next gc completes when it stops between the record and the file", async () => {
    const asset = await addOne(1);
    const none = async () => new Set<string>();
    const interrupted = runAssetsGc({}, dependencies({
      ...later(8), referencedRefs: none,
      hooks: { afterRecordRemoved: () => { throw new Error("stopped after the record"); } },
    }));
    await expect(interrupted).rejects.toThrow("stopped after the record");
    // The record is gone and the file is not: the image is not in the library, and nothing partial answers for it.
    expect(JSON.parse((await runAssetsList({ json: true }, dependencies())).stdout)).toEqual([]);
    expect(await storedFiles()).toEqual([`${asset.ref.slice(7)}.png`]);

    const next = await runAssetsGc({ json: true }, dependencies({ ...later(8), referencedRefs: none }));
    expect(JSON.parse(next.stdout)).toEqual({ removed: [], removedFiles: [`sha256/${asset.ref.slice(7, 9)}/${asset.ref.slice(7)}.png`], kept: 0 });
    expect(await storedFiles()).toEqual([]);
  });

  it("does not remove a file with no record that is younger than 7 days", async () => {
    const asset = await addOne(1);
    const store = await AssetStore.open(home);
    try {
      await store.remove(asset.ref);
      // Put the file back, as an add that has written it and not yet recorded it would have.
      await writeFile(join(store.assetsPath, "sha256", asset.ref.slice(7, 9), `${asset.ref.slice(7)}.png`), png(1));
    } finally {
      store.close();
    }
    const result = await runAssetsGc({ json: true }, dependencies({ ...later(6), referencedRefs: async () => new Set() }));
    expect(JSON.parse(result.stdout).removedFiles).toEqual([]);
    expect(await storedFiles()).toHaveLength(1);
  });
});

describe("diffpanel assets files", () => {
  it("leaves names the library does not give files alone", async () => {
    await addOne(1);
    await mkdir(join(home, "assets", "sha256", "zz"));
    const stray = join(home, "assets", "sha256", "zz", "notes.txt");
    await writeFile(stray, "keep");
    await utimes(stray, new Date(0), new Date(0));
    await runAssetsGc({}, dependencies({ ...later(8), referencedRefs: async () => new Set() }));
    expect((await stat(stray)).isFile()).toBe(true);
  });
});
