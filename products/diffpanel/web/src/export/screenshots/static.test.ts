import { JSDOM } from "jsdom";
import { reviewDecisionsSchema, validateReviewRequest, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import { expect, it, vi } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import mondayDecisions from "../../../../examples/reports/monday-decisions.json";
import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
import { renderExport } from "../render";
import { webpUri } from "./encode";
import { EncodeThread } from "./encode-thread";
import { inlineScreenshots, type ScreenshotSource, type SourceImage } from "./inline";

// What an exported page shows without scripts, and how it shows an image that is turned, damaged or not readable.
// Synthetic data only: the repository is public.
type Shot = ScreenshotsEvidence["shots"][number];
const ref = (index: number) => `sha256:${index.toString(16).padStart(64, "0")}`;
const shot = (id: string, before: string | null, after: string | null): Shot =>
  ({ id, label: `View ${id}`, viewport: { width: 40, height: 30 }, theme: "light", before, after });

const image = (extra: Partial<SourceImage> = {}): SourceImage => ({ width: 40, height: 30, data: new Uint8Array(40 * 30 * 4).fill(200), ...extra });
const compared = {
  diff: { beforeSize: { width: 40, height: 30 }, afterSize: { width: 40, height: 30 }, width: 40, height: 30, changedPixels: 12, totalPixels: 1200, areas: [] },
  mask: Uint8Array.from([1, 2, 3]),
};

async function exported(shots: Shot[], source: Partial<ScreenshotSource> = {}, blocks = 1) {
  const request = structuredClone(monday) as unknown as ReviewRequest;
  const decision = request.items.find((item) => item.type !== "report") as ReviewDecisionItem;
  decision.evidence = Array.from({ length: blocks }, (_, index) =>
    ({ type: "screenshots", id: `block-${index}`, title: "Sample", caption: "Sample caption", for: { items: ["hunk-1"] }, shots }));
  const checked = validateReviewRequest(request);
  if (!checked.valid) throw new Error(JSON.stringify(checked.errors));
  const input = { request: checked.request, decisions: reviewDecisionsSchema.parse(mondayDecisions), exportedAt: "2026-12-20T09:21:00Z" };
  const screenshots = await inlineScreenshots(input, async () => ({ image: async () => image(), diff: async () => compared, close: () => {}, ...source }));
  return { screenshots, html: renderExport({ ...input, screenshots }).html };
}

const withoutScripts = (html: string) => new JSDOM(html).window.document;

async function withScripts(html: string) {
  const { window } = new JSDOM(html, { url: "file:///export.html", runScripts: "dangerously" });
  await vi.waitFor(() => expect(window.document.querySelector('[data-evidence="screenshots"]')).not.toBeNull());
  await new Promise((resolve) => window.setTimeout(resolve, 20));
  return window;
}

/** The address and the turn an image element, or one that refers to it, is drawn with. */
function drawn(document: Document, label: string) {
  const svg = document.querySelector(`svg[aria-label="${label}"]`)!;
  const from = svg.querySelector("use")?.getAttribute("href");
  const element = from ? document.querySelector(from)! : svg.querySelector("image")!;
  return { href: element.getAttribute("href"), viewBox: svg.getAttribute("viewBox"), turn: svg.querySelector("g")!.getAttribute("transform") };
}

const UPRIGHT = "matrix(1 0 0 1 0 0)";

it("shows every view's images and labels without scripts, and carries each image once", async () => {
  const shots = [shot("one", ref(1), ref(2)), shot("same", ref(1), ref(1)), shot("new", null, ref(3)), shot("gone", ref(2), null)];
  // Images that differ, so that each has its own address.
  const { html, screenshots } = await exported(shots, { image: async (of) => image({ data: new Uint8Array(4800).fill(Number(of.at(-1)) * 40) }) }, 2);
  const document = withoutScripts(html);
  const blocks = [...document.querySelectorAll("[data-screenshots]")];
  expect(blocks).toHaveLength(2);
  for (const block of blocks) {
    expect([...block.querySelectorAll("p strong")].map((label) => label.textContent)).toEqual(shots.map(({ label }) => label));
    expect([...block.querySelectorAll("figcaption")].map((side) => side.textContent)).toEqual(shots.flatMap(() => ["Before", "After"]));
    expect([...block.querySelectorAll("svg")].map((svg) => svg.getAttribute("aria-label"))).toEqual([
      "View one, before", "View one, after", "View same, before", "View same, after", "View new, after", "View gone, before",
    ]);
    expect(block.textContent).toContain("Sample caption");
    expect(block.textContent).toContain("New screen");
    expect(block.textContent).toContain("Screen removed");
    expect(block.querySelectorAll(".frame.missing")).toHaveLength(0);
  }
  const shown = { "View one, before": 1, "View one, after": 2, "View same, before": 1, "View same, after": 1, "View new, after": 3, "View gone, before": 2 };
  for (const [label, index] of Object.entries(shown)) expect(drawn(document, label).href).toBe(screenshots.images[ref(index)]);
  for (const uri of Object.values(screenshots.images)) expect(html.split(uri)).toHaveLength(2);
});

it("gives the viewer the images of the page, also in its second block", async () => {
  const { html, screenshots } = await exported([shot("one", ref(1), ref(2))], {}, 2);
  const { document } = await withScripts(html);
  const sources = [...document.querySelectorAll("img.shot")].map((element) => element.getAttribute("src"));
  expect(sources).toEqual([ref(1), ref(2), ref(1), ref(2)].map((of) => screenshots.images[of]));
  expect(document.querySelectorAll("[data-image]")).toHaveLength(0);
});

it.each([
  [2, "40 30", "matrix(-1 0 0 1 40 0)"], [3, "40 30", "matrix(-1 0 0 -1 40 30)"], [4, "40 30", "matrix(1 0 0 -1 0 30)"],
  [5, "30 40", "matrix(0 1 1 0 0 0)"], [6, "30 40", "matrix(0 1 -1 0 30 0)"], [7, "30 40", "matrix(0 -1 -1 0 30 40)"], [8, "30 40", "matrix(0 -1 1 0 0 40)"],
])("turns a single image with EXIF orientation %i upright, with and without scripts", async (orientation, size, turn) => {
  const { html } = await exported([shot("new", null, ref(1))], { image: async () => image({ orientation }) });
  const upright = { viewBox: `0 0 ${size}`, turn };
  expect(drawn(withoutScripts(html), "View new, after")).toMatchObject(upright);
  expect(drawn((await withScripts(html)).document, "View new, after")).toMatchObject(upright);
});

it("turns a pair without a comparison, and draws a compared pair as it is stored", async () => {
  const turned = { image: async () => image({ orientation: 6 }) };
  const shots = [shot("pair", ref(1), ref(2))];
  const plain = await exported(shots, { ...turned, diff: async () => undefined });
  for (const document of [withoutScripts(plain.html), (await withScripts(plain.html)).document]) {
    for (const side of ["before", "after"]) expect(drawn(document, `View pair, ${side}`)).toMatchObject({ viewBox: "0 0 30 40", turn: "matrix(0 1 -1 0 30 0)" });
  }
  const pair = await exported(shots, turned);
  expect(drawn(withoutScripts(pair.html), "View pair, before")).toMatchObject({ viewBox: "0 0 40 30", turn: UPRIGHT });
  const { document } = await withScripts(pair.html);
  const viewer = document.querySelector('[data-evidence="screenshots"]')!;
  expect([...viewer.querySelectorAll("img.shot")].map((element) => element.getAttribute("alt"))).toEqual(["View pair, before", "View pair, after"]);
  expect([...viewer.querySelectorAll("svg[role=img]")].map((svg) => svg.outerHTML)).toEqual([]);
});

it("turns the thumbnails of the filmstrip too", async () => {
  const { html } = await exported([shot("one", ref(1), ref(2)), shot("two", ref(2), ref(1))], { image: async (of) => image(of === ref(2) ? { orientation: 6 } : {}) });
  const { document } = await withScripts(html);
  const [first, second] = [...document.querySelectorAll(".thumb .preview")];
  expect(first!.querySelector("svg.cover g")!.getAttribute("transform")).toBe("matrix(0 1 -1 0 30 0)");
  expect(second!.querySelector("svg")).toBeNull();
  expect(second!.querySelector("img")).not.toBeNull();
});

it.each([
  ["unconverted", "The after image could not be converted", "its image data is damaged"],
  ["unreadable", "The after image could not be read", "Allow reading it, then export the review again."],
] as const)("says that an image is %s, and not that it is missing", async (problem, title, detail) => {
  const { html, screenshots } = await exported([shot("new", null, ref(1)), shot("other", null, ref(2))], { image: async (of) => of === ref(1) ? problem : image() });
  expect(Object.keys(screenshots.images)).toEqual([ref(2)]);
  const plain = withoutScripts(html).querySelector("[data-screenshots]")!;
  const { document, Event } = await withScripts(html);
  const viewer = document.querySelector('[data-evidence="screenshots"]')!;
  // jsdom loads no images; a browser reports this address as one that failed.
  viewer.querySelector('img[alt="View new, after"]')!.dispatchEvent(new Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const place of [plain, viewer]) {
    expect(place.textContent).toContain(title);
    expect(place.textContent).toContain(detail);
    expect(place.textContent).toContain(ref(1));
    expect(place.textContent).not.toMatch(/missing/i);
  }
  expect(viewer.querySelector(".thumb .chip")!.textContent).toBe("Unavailable");
});

it.each([["no comparison", null], ["a comparison over the limit", undefined]])("asks once for a pair with %s", async (_, answer) => {
  const diff = vi.fn(async () => answer);
  await exported([shot("one", ref(1), ref(2)), shot("two", ref(1), ref(2)), shot("back", ref(2), ref(1))], { diff }, 2);
  expect(diff.mock.calls).toEqual([[ref(1), ref(2)], [ref(2), ref(1)]]);
});

it("lets other work run while it encodes, and passes a failure on", async () => {
  let turns = 0;
  const timer = setInterval(() => { turns += 1; }, 1);
  try {
    const { screenshots } = await exported([shot("new", null, ref(1))], { image: async () => image({ width: 1600, height: 1600, data: new Uint8Array(1600 * 1600 * 4).fill(90) }) });
    expect(screenshots.images[ref(1)]).toMatch(/^data:image\/webp;base64,/);
    expect(turns).toBeGreaterThan(0);
  } finally {
    clearInterval(timer);
  }
  const close = vi.fn();
  await expect(exported([shot("new", null, ref(1))], { image: async () => image({ width: 0, height: 0, data: new Uint8Array(0) }), close })).rejects.toThrow("could not be encoded");
  expect(close).toHaveBeenCalledTimes(1);
});

it("keeps the pixels of a larger buffer that it encodes a part of", async () => {
  const whole = new Uint8Array(4 + 4800).fill(120);
  const { screenshots } = await exported([shot("new", null, ref(1))], { image: async () => image({ data: whole.subarray(4) }) });
  expect(screenshots.images[ref(1)]).toBe(await webpUri(image({ data: new Uint8Array(4800).fill(120) })));
  expect(whole).toHaveLength(4804);
});

it("closes the encoder when releasing the screenshot source throws", async () => {
  const encode = vi.spyOn(EncodeThread.prototype, "webpUri").mockResolvedValue("data:image/webp;base64,");
  const closeEncoder = vi.spyOn(EncodeThread.prototype, "close");
  const error = new Error("test source close failed");
  try {
    await expect(exported([shot("new", null, ref(1))], { close: () => { throw error; } })).rejects.toBe(error);
    expect(encode).toHaveBeenCalledOnce();
    expect(closeEncoder).toHaveBeenCalledOnce();
  } finally {
    closeEncoder.mockRestore();
    encode.mockRestore();
  }
});

it.each([["opaque", 255], ["see-through", 90]])("carries the colour profile of an image (%s) in a valid WebP file", async (_, alpha) => {
  const profile = Uint8Array.from({ length: 131 }, (_byte, index) => index);
  const data = new Uint8Array(4800).fill(alpha);
  const bytes = Buffer.from((await webpUri(image({ data, profile }))).split(",")[1]!, "base64");
  expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
  const chunks = new Map<string, Buffer>();
  for (let at = 12; at < bytes.length;) {
    const length = bytes.readUInt32LE(at + 4);
    chunks.set(bytes.toString("latin1", at, at + 4), bytes.subarray(at + 8, at + 8 + length));
    at += 8 + length + (length % 2);
  }
  expect([...chunks.keys()]).toEqual(alpha === 255 ? ["VP8X", "ICCP", "VP8 "] : ["VP8X", "ICCP", "ALPH", "VP8 "]);
  expect([...chunks.get("ICCP")!]).toEqual([...profile]);
  const header = chunks.get("VP8X")!;
  expect([header[0], header.readUIntLE(4, 3) + 1, header.readUIntLE(7, 3) + 1]).toEqual([alpha === 255 ? 0x20 : 0x30, 40, 30]);
});
