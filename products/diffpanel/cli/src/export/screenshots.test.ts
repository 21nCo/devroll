import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { runExport } from "./export-command.js";
import { buildExport } from "./export.js";
import { clock, mondayBundle, renderer } from "./fixture.js";
import { librarySource } from "./screenshots.js";

// Screenshots of a review in the local library, through to the exported page.
// The storage package's own JPEG library, which can write one too.
const jpeg = createRequire(createRequire(import.meta.url).resolve("@diffpanel/storage"))("jpeg-js") as {
  encode(image: { width: number; height: number; data: Uint8Array }, quality: number): { data: Buffer };
};
const EXPORTED_AT = "2026-12-20T09:21:00.000Z";

let home: string;
let request: ReviewRequest;
let refs: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-export-screenshots-"));
  const library = await AssetStore.open(home);
  refs = [];
  for (const png of TINY_PNGS) refs.push((await library.addBytes(png)).asset.ref);
  library.close();
  request = await mondayBundle();
  const viewport = { width: 1440, height: 900 };
  request.items.find(isDecisionItem)!.evidence = [{
    type: "screenshots", id: "shots", title: "Before and after", for: { items: ["hunk-1"] },
    shots: [
      { id: "one", label: "One", viewport, theme: "light", before: refs[0]!, after: refs[1]! },
      { id: "two", label: "Two", viewport, theme: "light", before: refs[1]!, after: refs[2]! },
    ],
  }];
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
});

afterEach(() => rm(home, { recursive: true, force: true }));

const written = async () => {
  const [html] = (await runExport({ reviewId: request.reviewId }, { home, renderer, now: clock(EXPORTED_AT) })).split("\n");
  return readFile(html!, "utf8");
};
/** The images are in the page itself, the comparisons in its data. */
const carried = (html: string) => ({
  ...JSON.parse(/<script type="application\/json" id="diffpanel-screenshots">(.*?)<\/script>/.exec(html)![1]!),
  images: Object.fromEntries([...html.matchAll(/<image [^>]*data-image="([^"]+)" href="([^"]+)"/g)].map(([, of, uri]) => [of, uri])),
}) as {
  images: Record<string, string>; diffs: Record<string, { diff: { changedPixels: number; totalPixels: number; areas: unknown[] }; mask: string }>;
};

it("puts the library's images and masks in the page, by the command and by the daemon alike", async () => {
  const html = await written();
  const { images, diffs } = carried(html);
  expect(Object.keys(images)).toEqual(refs);
  expect(Object.values(images).every((uri) => uri.startsWith("data:image/webp;base64,"))).toBe(true);
  expect(Object.keys(diffs)).toEqual([`${refs[0]} ${refs[1]}`, `${refs[1]} ${refs[2]}`]);
  for (const { diff, mask } of Object.values(diffs)) {
    expect(diff).toMatchObject({ changedPixels: 1, totalPixels: 1, areas: [{ x: 0, y: 0, width: 1, height: 1 }] });
    expect(mask.startsWith("data:image/png;base64,iVBORw0KGgo")).toBe(true);
  }
  expect(html).not.toContain("/api/assets");

  const daemon = await startReviewDaemon({ home, port: 0, renderer, now: clock(EXPORTED_AT) });
  try {
    const response = await fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?format=html`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
    });
    expect(await response.text()).toBe(html);
  } finally {
    await daemon.close();
  }
});

it("still exports when an image is gone from the library", async () => {
  const library = await AssetStore.open(home);
  await rm(library.pathOf(refs[0]!));
  await library.remove(refs[2]!);
  library.close();
  const { images, diffs } = carried(await written());
  expect(Object.keys(images)).toEqual([refs[1]]);
  expect(diffs).toEqual({});
});

it("carries a JPEG that is too large to compare, resized like any other image", async () => {
  const [width, height] = [4000, 7000];
  const large = (shade: number) => jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, shade) }, 50).data;
  const library = await AssetStore.open(home);
  const [before, after] = [(await library.addBytes(large(90))).asset.ref, (await library.addBytes(large(160))).asset.ref];
  library.close();
  const evidence = request.items.find(isDecisionItem)!.evidence![0] as { shots: object[] };
  const shot = { viewport: { width, height }, theme: "light" };
  evidence.shots = [{ id: "new", label: "New", ...shot, before: null, after }, { id: "both", label: "Both", ...shot, before, after }];
  const { html } = await buildExport({ getReview: async () => ({ request, decisions: { decisions: [] } as never }) }, renderer, request, clock(EXPORTED_AT), () => librarySource(home));
  const { images, diffs } = carried(await html());
  expect(Object.keys(images)).toEqual([after, before]);
  for (const uri of Object.values(images)) {
    // The size in the header of a WebP image without transparency.
    const bytes = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
    expect([bytes.readUInt16LE(26), bytes.readUInt16LE(28)]).toEqual([1600, 2800]);
  }
  expect(diffs).toEqual({});
}, 60_000);

it("serves the JSON file without opening the image library", async () => {
  // A library that cannot be opened: its database is not one.
  for (const suffix of ["", "-wal", "-shm"]) await rm(join(home, `assets.sqlite${suffix}`), { force: true });
  await writeFile(join(home, "assets.sqlite"), "not a database ".repeat(100));
  const inlined = vi.fn();
  const watched = async () => {
    const real = await renderer();
    return { ...real, inlineScreenshots: (...input: Parameters<NonNullable<typeof real.inlineScreenshots>>) => { inlined(); return real.inlineScreenshots!(...input); } };
  };
  const daemon = await startReviewDaemon({ home, port: 0, renderer: watched, now: clock(EXPORTED_AT) });
  try {
    const download = (format: string) => fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?format=${format}`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
    });
    const response = await download("json");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ exportedAt: EXPORTED_AT, request: { reviewId: request.reviewId } });
    expect(inlined).not.toHaveBeenCalled();
    // The page does need the library.
    expect((await download("html")).status).toBe(500);
    expect(inlined).toHaveBeenCalledTimes(1);
  } finally {
    await daemon.close();
  }
});

it("gives the page of an Export sheet its screenshots, also when the JSON file came first", async () => {
  const daemon = await startReviewDaemon({ home, port: 0, renderer, now: clock(EXPORTED_AT) });
  try {
    const download = async (format: string) => (await fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?format=${format}&pair=sheet-1`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(8_000),
    })).text();
    expect(JSON.parse(await download("json"))).toMatchObject({ exportedAt: EXPORTED_AT });
    expect(Object.keys(carried(await download("html")).images)).toEqual(refs);
  } finally {
    await daemon.close();
  }
});

it("reads the screenshots of one build once, when its page is first asked for", async () => {
  const open = vi.fn(() => librarySource(home));
  const built = await buildExport({ getReview: async () => ({ request, decisions: { decisions: [] } as never }) }, renderer, request, clock(EXPORTED_AT), open);
  expect(JSON.parse(built.json)).toMatchObject({ exportedAt: EXPORTED_AT });
  expect(open).not.toHaveBeenCalled();
  open.mockRejectedValueOnce(new Error("Synthetic read failure"));
  await expect(built.html()).rejects.toThrow("Synthetic read failure");
  const [page, again] = await Promise.all([built.html(), built.html()]);
  expect(Object.keys(carried(page).images)).toEqual(refs);
  expect(again).toBe(page);
  expect(open).toHaveBeenCalledTimes(2);
});

it("needs a storage package that has the image decoder", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
  const [, major, minor, patch] = /^>=(\d+)\.(\d+)\.(\d+) /.exec(manifest.dependencies["@diffpanel/storage"]!)!.map(Number);
  // 0.0.3 is on npm without `decodeImage`: a CLI installed beside it would not start.
  expect(major! * 1e6 + minor! * 1e3 + patch!).toBeGreaterThan(3);
});
