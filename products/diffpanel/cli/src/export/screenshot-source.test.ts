import { mkdtemp, rm, truncate } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore, readImageMetadata, type AssetType } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LibraryImages } from "../assets/library-images.js";
import { startReviewDaemon } from "../serve/index.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { exportAndNotify } from "./backup.js";
import { DownloadPairs } from "./download-pairs.js";
import { buildExport } from "./export.js";
import { clock, mondayBundle, renderer } from "./fixture.js";
import { grayProfile, pngChunk, profileChunk, solidPng, wideProfile } from "./image-fixture.js";
import { colourProfile, exifOrientation } from "./image-metadata.js";
import { librarySource } from "./screenshots.js";

// What an export reads of an image beside its pixels, and what it does with one it cannot give. Synthetic images only.
// The storage package's own JPEG library, which can write one too.
const jpeg = createRequire(createRequire(import.meta.url).resolve("@diffpanel/storage"))("jpeg-js") as {
  encode(image: { width: number; height: number; data: Uint8Array }, quality: number): { data: Buffer };
};
const EXPORTED_AT = "2026-12-20T09:21:00.000Z";

let home: string;
let request: ReviewRequest;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-screenshot-source-"));
  request = await mondayBundle();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

async function add(...images: Uint8Array[]): Promise<string[]> {
  const library = await AssetStore.open(home);
  try {
    const refs = [];
    for (const image of images) refs.push((await library.addBytes(image)).asset.ref);
    return refs;
  } finally {
    library.close();
  }
}

/** The page of the review with these shots on its first decision, and whether its screenshots were incomplete. */
async function page(...pairs: [before: string | null, after: string | null][]) {
  showing(...pairs);
  const built = await buildExport({ getReview: async () => ({ request, decisions: { decisions: [] } as never }) }, renderer, request, clock(EXPORTED_AT), () => librarySource(home));
  const html = await built.html();
  return { html, incomplete: await built.incompleteScreenshots() };
}
function showing(...pairs: [before: string | null, after: string | null][]) {
  request.items.find(isDecisionItem)!.evidence = [{
    type: "screenshots", id: "shots", title: "Sample", for: { items: ["hunk-1"] },
    shots: pairs.map(([before, after], index) => ({ id: `shot-${index}`, label: `View ${index}`, viewport: { width: 40, height: 30 }, theme: "light", before, after })),
  }];
}

function segment(marker: number, data: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
}
/** A JPEG with these segments in front of its own. */
function photo(shade: number, size: [number, number], ...segments: Buffer[]): Buffer {
  const [width, height] = size;
  const { data } = jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, shade) }, 60);
  return Buffer.concat([data.subarray(0, 2), ...segments, data.subarray(2)]);
}
/** EXIF data with an orientation, after another tag, in either byte order. */
function exif(orientation: number, order: "II" | "MM" = "MM"): Buffer {
  const data = Buffer.alloc(8 + 2 + 24 + 4);
  const short = (value: number, at: number) => order === "II" ? data.writeUInt16LE(value, at) : data.writeUInt16BE(value, at);
  const long = (value: number, at: number) => order === "II" ? data.writeUInt32LE(value, at) : data.writeUInt32BE(value, at);
  data.write(order, 0, "latin1");
  short(42, 2);
  long(8, 4);
  short(2, 8);
  for (const [at, tag, value] of [[10, 0x0103, 6], [22, 0x0112, orientation]] as const) {
    short(tag, at);
    short(3, at + 2);
    long(1, at + 4);
    short(value, at + 8);
  }
  return segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), data]));
}

/** Where the first chunk after the header starts. */
const AFTER_HEADER = 33;
const withChunk = (png: Buffer, chunk: Buffer) => Buffer.concat([png.subarray(0, AFTER_HEADER), chunk, png.subarray(AFTER_HEADER)]);
/** A PNG with a valid structure whose pixel data cannot be unpacked. */
const DAMAGED = Buffer.concat([TINY_PNGS[0]!.subarray(0, AFTER_HEADER), pngChunk("IDAT", Buffer.from("not compressed")), pngChunk("IEND", Buffer.alloc(0))]);

const profileOf = (type: AssetType, bytes: Buffer) => colourProfile(readImageMetadata(type, bytes));
const turnOf = (type: AssetType, bytes: Buffer) => exifOrientation(type, readImageMetadata(type, bytes));

/** The turn each image of the page is drawn with, by its label. */
const turns = (html: string) => Object.fromEntries([...html.matchAll(/<svg[^>]*viewBox="([^"]*)"[^>]*aria-label="([^"]*)"[^>]*>\s*<g transform="([^"]*)"/g)]
  .map(([, box, label, turn]) => [label, `${box} | ${turn}`]));

it("shows a new and a removed photo with EXIF orientation 6 upright, as the app does", async () => {
  const [first, second] = await add(photo(90, [40, 30], exif(6)), photo(160, [40, 30], exif(6, "II")));
  const { html } = await page([null, first!], [second!, null]);
  const upright = "0 0 30 40 | matrix(0 1 -1 0 30 0)";
  expect(turns(html)).toEqual({ "View 0, after": upright, "View 1, before": upright });
});

it("turns a pair above the comparison limit, and keeps a compared pair as it is stored", async () => {
  const large = [photo(90, [6000, 4200], exif(6)), photo(160, [6000, 4200], exif(6))];
  const small = [photo(90, [40, 30], exif(6)), photo(160, [40, 30], exif(6))];
  const [before, after, first, second] = await add(...large, ...small);
  const { html } = await page([before!, after!], [first!, second!]);
  const upright = "0 0 4200 6000 | matrix(0 1 -1 0 4200 0)";
  const stored = "0 0 40 30 | matrix(1 0 0 1 0 0)";
  expect(turns(html)).toEqual({ "View 0, before": upright, "View 0, after": upright, "View 1, before": stored, "View 1, after": stored });
}, 60_000);

it("says that a damaged image could not be converted", async () => {
  const [damaged, whole] = await add(DAMAGED, TINY_PNGS[1]!);
  const { html, incomplete } = await page([damaged!, whole!]);
  expect(html).toContain("The before image could not be converted");
  expect(html).not.toContain("missing from the library</strong>");
  expect(incomplete).toBe(true);
});

it("exports the other screenshots when a stored WebP no longer has a complete header", async () => {
  // A 1 x 1 lossless WebP, valid when added to the library.
  const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
  const [damaged, whole] = await add(webp, TINY_PNGS[1]!);
  const library = await AssetStore.open(home);
  try {
    await truncate(library.pathOf(damaged!), 7);
  } finally {
    library.close();
  }
  const { html, incomplete } = await page([damaged!, whole!]);
  expect(html).toContain("The before image could not be converted");
  expect(Object.keys(turns(html))).toEqual(["View 0, after"]);
  expect(incomplete).toBe(true);
});

it.each(["EACCES", "EPERM"])("exports the page when a file may not be read (%s), and says so", async (code) => {
  const [locked, open] = await add(TINY_PNGS[0]!, TINY_PNGS[1]!);
  const read = LibraryImages.prototype.image;
  vi.spyOn(LibraryImages.prototype, "image").mockImplementation(function (this: LibraryImages, ref) {
    return ref === locked ? Promise.reject(Object.assign(new Error(`${code}: permission denied`), { code })) : read.call(this, ref);
  });
  const { html, incomplete } = await page([locked!, open!]);
  expect(html).toContain("The before image could not be read");
  expect(html).not.toContain("missing from the library</strong>");
  expect(Object.keys(turns(html))).toEqual(["View 0, after"]);
  expect(incomplete).toBe(true);
});

it("still stops for a failure that is about more than one image", async () => {
  const [ref] = await add(TINY_PNGS[0]!);
  vi.spyOn(LibraryImages.prototype, "image").mockRejectedValue(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
  await expect(page([null, ref!])).rejects.toThrow("EIO");
});

/** The ICC profile in the first image of a page. */
function exportedProfile(html: string): Buffer | undefined {
  const image = Buffer.from(/href="data:image\/webp;base64,([^"]+)"/.exec(html)![1]!, "base64");
  return readImageMetadata("image/webp", image).profile;
}

it.each([["a small one", 0], ["one above 1 MB", 1024 * 1024]])("carries the colour profile of a PNG into the exported image: %s", async (_, extra) => {
  const icc = wideProfile(extra);
  const [ref] = await add(solidPng([200, 40, 40], profileChunk(icc)));
  const { html } = await page([null, ref!]);
  expect(exportedProfile(html)?.equals(icc)).toBe(true);
});

it("gives a grey PNG's pixels an RGB profile with the curve of its own", async () => {
  const [ref] = await add(solidPng([100], profileChunk(grayProfile(1.2))));
  const { html } = await page([null, ref!]);
  const icc = exportedProfile(html)!;
  expect(icc.toString("latin1", 12, 24)).toBe("mntrRGB XYZ ");
  expect(icc.readUInt32BE(0)).toBe(icc.length);
  const tags = Array.from({ length: icc.readUInt32BE(128) }, (_, index) => 132 + index * 12)
    .map((at) => [icc.toString("latin1", at, at + 4), icc.subarray(icc.readUInt32BE(at + 4), icc.readUInt32BE(at + 4) + icc.readUInt32BE(at + 8))] as const);
  expect(tags.map(([name]) => name)).toEqual(["desc", "cprt", "wtpt", "rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"]);
  for (const [name, data] of tags) {
    if (name.endsWith("TRC")) expect(data.readUInt16BE(12)).toBe(Math.round(1.2 * 256));
  }
});

it("reads a profile of each type, and leaves out one that is damaged, incomplete or for other colours", () => {
  const icc = wideProfile();
  const parts = [[2, icc.subarray(150)], [1, icc.subarray(0, 150)]] as const;
  const inSegments = (total: number) => photo(90, [8, 8], ...parts.map(([number, data]) =>
    segment(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([number, total]), data]))));
  expect(profileOf("image/png", solidPng([9, 9, 9], profileChunk(icc)))).toEqual(icc);
  expect(profileOf("image/jpeg", inSegments(2))).toEqual(icc);

  expect(profileOf("image/jpeg", inSegments(3))).toBeUndefined();
  expect(profileOf("image/png", solidPng([9, 9, 9], profileChunk(grayProfile(1.2))))).toBeUndefined();
  expect(profileOf("image/png", solidPng([9], profileChunk(grayProfile(1.2).subarray(0, 140))))).toBeUndefined();
  expect(profileOf("image/png", solidPng([9, 9, 9], pngChunk("iCCP", Buffer.from("Sample\0\0damaged"))))).toBeUndefined();
  expect(profileOf("image/png", solidPng([9, 9, 9]))).toBeUndefined();
});

it("reads an orientation from 2 to 8, and passes over anything else", () => {
  for (const order of ["II", "MM"] as const) {
    for (const value of [2, 3, 4, 5, 6, 7, 8]) expect(turnOf("image/jpeg", photo(90, [8, 8], exif(value, order)))).toBe(value);
    for (const value of [0, 1, 9]) expect(turnOf("image/jpeg", photo(90, [8, 8], exif(value, order)))).toBeUndefined();
  }
  expect(turnOf("image/jpeg", photo(90, [8, 8]))).toBeUndefined();
  const whole = exif(6);
  // Cut short anywhere, the data gives no orientation and no error.
  for (let length = 4; length < whole.length - 6; length += 1) {
    expect(() => turnOf("image/jpeg", photo(90, [8, 8], segment(0xe1, whole.subarray(4, length))))).not.toThrow();
  }
  expect(turnOf("image/png", TINY_PNGS[0]!)).toBeUndefined();
  // A PNG holds the same data without the name in front. A browser turns it too, and does not turn a WebP.
  const turned = withChunk(TINY_PNGS[0]!, pngChunk("eXIf", whole.subarray(10)));
  expect(turnOf("image/png", turned)).toBe(6);
  expect(exifOrientation("image/webp", readImageMetadata("image/png", turned))).toBeUndefined();
  // A marker without a length may stand in front of the data.
  expect(turnOf("image/jpeg", photo(90, [8, 8], Buffer.from([0xff, 0x01]), exif(6)))).toBe(6);
});

it("does not read the screenshots of an export that a newer Submit replaced", async () => {
  const [before, after] = await add(TINY_PNGS[0]!, TINY_PNGS[1]!);
  showing([before!, after!]);
  const screenshots = vi.fn(() => librarySource(home));
  const store = { getReview: async () => ({ request, decisions: { decisions: [] } as never }) };
  const services = { renderer, now: clock(EXPORTED_AT), directory: join(home, "exports"), screenshots };
  expect(await exportAndNotify(store, services, request, { isSuperseded: () => true })).toBeUndefined();
  expect(screenshots).not.toHaveBeenCalled();
  expect(await exportAndNotify(store, services, request, { isSuperseded: () => false })).toMatchObject({ screenshots: 2 });
  expect(screenshots).toHaveBeenCalledTimes(1);
});

it.each([["page", false], ["JSON file", true]])("keeps a pair while its page reads the screenshots and 4 other pairs finish, when the %s came first", async (_, jsonFirst) => {
  const [before, after] = await add(TINY_PNGS[0]!, TINY_PNGS[1]!);
  showing([before!, after!]);
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const slow = async () => {
    const real = await renderer();
    return { ...real, inlineScreenshots: async (...input: Parameters<NonNullable<typeof real.inlineScreenshots>>) => {
      if (reads++ === 0) await held;
      return real.inlineScreenshots!(...input);
    } };
  };
  let time = EXPORTED_AT;
  const daemon = await startReviewDaemon({ home, port: 0, renderer: slow, now: () => new Date(time) });
  const download = async (format: string, pair: number) => (await fetch(
    `${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?format=${format}&revision=1&pair=sheet-${pair}`,
    { headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(20_000) },
  )).text();
  try {
    if (jsonFirst) expect(JSON.parse(await download("json", 1))).toMatchObject({ exportedAt: EXPORTED_AT });
    const first = download("html", 1);
    first.catch(() => {});
    await vi.waitFor(() => expect(reads).toBe(1), 5_000);
    time = "2026-12-20T09:25:00.000Z";
    for (const pair of [2, 3, 4, 5]) await download("html", pair);
    // Both while the page is made and after it, the JSON file is the one of that page.
    expect(JSON.parse(await download("json", 1))).toMatchObject({ exportedAt: EXPORTED_AT });
    release();
    expect(await first).toContain(`datetime="${EXPORTED_AT}"`);
    expect(JSON.parse(await download("json", 1))).toMatchObject({ exportedAt: EXPORTED_AT });
    // The page of pair 1 was done last, so pair 2 is the oldest and the one that went.
    time = "2026-12-20T09:26:00.000Z";
    expect(JSON.parse(await download("json", 3))).toMatchObject({ exportedAt: "2026-12-20T09:25:00.000Z" });
    expect(JSON.parse(await download("json", 2))).toMatchObject({ exportedAt: time });
  } finally {
    release();
    await daemon.close();
  }
}, 30_000);

it("gives every request the pair a page is made from, and lets it go at the end of its time", async () => {
  vi.useFakeTimers({ now: new Date(EXPORTED_AT) });
  try {
    const pairs = new DownloadPairs<number>();
    const build = vi.fn(async () => build.mock.calls.length);
    const wanted = { reviewId: "synthetic-review", revision: 1 };
    const now = () => new Date();
    const ask = () => pairs.get("sheet-1", wanted, now, build);
    const start = () => {
      let finish!: () => void;
      const done = pairs.use("sheet-1", wanted, now, build, (built) => new Promise<number>((resolve) => { finish = () => resolve(built); }));
      return { done, finish: () => finish() };
    };
    // The page of a pair that is there already ends after the pair's time.
    expect(await ask()).toBe(1);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    const late = start();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(await ask()).toBe(1);
    late.finish();
    expect(await late.done).toBe(1);
    // It is gone from memory, not only too old: a clock set back does not bring it back.
    vi.setSystemTime(new Date(EXPORTED_AT));
    expect(await ask()).toBe(2);

    // A page that ends in time leaves the pair the rest of it, and no more.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const early = start();
    await vi.advanceTimersByTimeAsync(60_000);
    early.finish();
    expect(await early.done).toBe(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(await ask()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    vi.setSystemTime(new Date(EXPORTED_AT));
    expect(await ask()).toBe(3);

    // A new page never starts from a pair whose time is over.
    vi.setSystemTime(new Date("2026-12-20T09:41:00.000Z"));
    const next = start();
    await vi.advanceTimersByTimeAsync(0);
    next.finish();
    expect(await next.done).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});
