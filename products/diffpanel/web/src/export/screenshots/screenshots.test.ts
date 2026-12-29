import { JSDOM } from "jsdom";
import { reviewDecisionsSchema, validateReviewRequest, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import monday from "../../../../examples/reports/monday-bundle.json";
import mondayDecisions from "../../../../examples/reports/monday-decisions.json";
import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
import { renderExport } from "../render";
import { MAX_WIDTH, shrink, webpUri, type Pixels } from "./encode";
import { inlineScreenshots, type ScreenshotSource } from "./inline";
import { screenshotScripts } from "./scripts";

// Synthetic data only: the repository is public.
const EXPORTED_AT = "2026-12-20T09:21:00Z";
const DECISIONS = reviewDecisionsSchema.parse(mondayDecisions);
const ref = (index: number) => `sha256:${index.toString(16).padStart(64, "0")}`;
const viewport = { width: 1440, height: 900 };

/** Six shots of twelve images. */
const SIX: ScreenshotsEvidence["shots"] = Array.from({ length: 6 }, (_, index) => ({
  id: `shot-${index}`, label: `View ${index}`, viewport, theme: "light", before: ref(index * 2), after: ref(index * 2 + 1),
}));

const block = (id: string, shots = SIX, extra: Partial<ScreenshotsEvidence> = {}): ScreenshotsEvidence =>
  ({ type: "screenshots", id, title: `Sample ${id}`, for: { items: ["hunk-1"] }, shots, ...extra });

/** The Monday example with these blocks on its first decision. */
function withBlocks(...blocks: ScreenshotsEvidence[]): ReviewRequest {
  const request = structuredClone(monday) as unknown as ReviewRequest;
  const decision = request.items.find((item) => item.type !== "report") as ReviewDecisionItem;
  decision.evidence = [...(decision.evidence ?? []), ...blocks];
  const result = validateReviewRequest(request);
  if (!result.valid) throw new Error(JSON.stringify(result.errors));
  return result.request;
}

function flat(width: number, height: number, rgba: readonly number[] = [40, 120, 200, 255]): Pixels {
  const data = new Uint8Array(width * height * 4);
  for (let at = 0; at < data.length; at += 1) data[at] = rgba[at % 4]!;
  return { width, height, data };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

/** A library that holds every ref but `missing`: small flat images, no two of one colour. */
function library(missing: string[] = []) {
  return {
    image: vi.fn<ScreenshotSource["image"]>(async (of) => missing.includes(of) ? null : flat(40, 30, [Number.parseInt(of.slice(-2), 16) * 10, 80, 90, 255])),
    diff: vi.fn<ScreenshotSource["diff"]>(async () => ({
      diff: {
        beforeSize: { width: 40, height: 30 }, afterSize: { width: 40, height: 30 }, width: 40, height: 30,
        changedPixels: 120, totalPixels: 1200, areas: [{ x: 1, y: 2, width: 10, height: 12 }],
      },
      mask: PNG,
    })),
    close: vi.fn(),
  };
}

async function exported(request: ReviewRequest, source = library()) {
  const input = { request, decisions: DECISIONS, exportedAt: EXPORTED_AT };
  const screenshots = await inlineScreenshots(input, async () => source);
  return { ...renderExport({ ...input, screenshots }), screenshots, source };
}

/** The page with its scripts run, and what it asked the network for. */
async function open(html: string) {
  const asked: string[] = [];
  const { window } = new JSDOM(html, {
    url: "file:///export.html",
    runScripts: "dangerously",
    beforeParse(page) {
      page.Element.prototype.scrollIntoView = () => {};
      page.fetch = (async (url: string) => {
        asked.push(url);
        throw new Error("The network is off.");
      }) as typeof fetch;
    },
  });
  await vi.waitFor(() => expect(window.document.querySelector('[data-evidence="screenshots"]')).not.toBeNull());
  await new Promise((resolve) => window.setTimeout(resolve, 20));
  return { window, document: window.document, asked };
}

const press = (scope: ParentNode, name: string) => {
  const button = [...scope.querySelectorAll("button")].find((entry) => entry.textContent!.trim() === name);
  if (!button) throw new Error(`No button "${name}"`);
  button.click();
  return new Promise((resolve) => setTimeout(resolve, 10));
};

const sources = (scope: ParentNode, selector = "img") => [...scope.querySelectorAll(selector)].map((image) => image.getAttribute("src")!);

const size = (uri: string) => {
  const bytes = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
  expect(bytes.toString("latin1", 0, 4) + bytes.toString("latin1", 8, 16)).toBe("RIFFWEBPVP8 ");
  return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
};

describe("the Monday example with six shots", () => {
  let result: Awaited<ReturnType<typeof exported>>;
  let page: Awaited<ReturnType<typeof open>>;
  beforeAll(async () => {
    result = await exported(withBlocks(block("checkout")));
  });
  // A fresh viewer for each test, so none depends on what another one picked.
  beforeEach(async () => {
    page = await open(result.html);
  });

  it("holds every image as WebP and every mask, with no address outside the file", () => {
    const images = Object.values(result.screenshots.images);
    expect(images).toHaveLength(12);
    expect(images.every((uri) => uri.startsWith("data:image/webp;base64,"))).toBe(true);
    expect(Object.values(result.screenshots.diffs).map(({ mask }) => mask)).toEqual(Array(6).fill("data:image/png;base64,iVBORw=="));
    expect(result.html).not.toContain("/api/assets");
    expect(result.html).not.toMatch(/(?:src|srcset|poster)=["']?(?:https?:|\/)/i);
    expect(result.html).not.toMatch(/url\(["']?(?:https?:|\/)/i);
    expect(result.source.close).toHaveBeenCalledTimes(1);
  });

  it("shows the viewer in its decision, with every view", () => {
    const viewer = page.document.querySelector('.decision [aria-label="Evidence"] [data-evidence="screenshots"]')!;
    expect(viewer.getAttribute("aria-label")).toBe("Screenshots: Sample checkout");
    expect([...viewer.querySelectorAll(".thumb .name strong")].map((name) => name.textContent)).toEqual(SIX.map(({ label }) => label));
    expect(viewer.textContent).not.toContain("Open this file in a web browser");
  });

  it.each([
    ["Side by side", "side"], ["Slider", "slider"], ["Toggle", "toggle"], ["Onion skin", "onion"], ["Changes", "diff"],
  ])("draws %s from the file, with the network off", async (name, mode) => {
    const viewer = page.document.querySelector('[data-evidence="screenshots"]')!;
    await press(viewer, name);
    const compare = viewer.querySelector(`[data-compare="${mode}"]`)!;
    const { images, diffs } = result.screenshots;
    const shown = sources(compare, "img.shot");
    expect(shown).toEqual(mode === "diff" ? [images[ref(1)]] : [images[ref(0)], images[ref(1)]]);
    expect(compare.querySelector("[data-compare-summary]")!.textContent).toBe("10% of pixels changed · 1 area");
    expect(sources(compare, "[data-mask]")).toEqual(mode === "diff" ? [Object.values(diffs)[0]!.mask] : []);
    if (mode !== "diff") await press(compare, "Mark changes");
    expect(compare.querySelector("[data-boxes] path")!.getAttribute("d")).toBe("M1 2h10v12h-10z");
    if (mode !== "diff") await press(compare, "Mark changes");
    expect(sources(page.document).every((src) => src.startsWith("data:image/"))).toBe(true);
    expect(page.asked).toEqual([]);
  });

  it("moves between the views with the filmstrip and the bracket keys", async () => {
    const viewer = page.document.querySelector('[data-evidence="screenshots"]')!;
    await press(viewer, "Side by side");
    const thumbs = [...viewer.querySelectorAll<HTMLButtonElement>(".thumb")];
    thumbs[2]!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sources(viewer, "img.shot")).toEqual([result.screenshots.images[ref(4)], result.screenshots.images[ref(5)]]);
    thumbs[2]!.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sources(viewer, "img.shot")).toEqual([result.screenshots.images[ref(6)], result.screenshots.images[ref(7)]]);
  });
});

it("limits the height of the images, and opens one at full size from the file with the network off", async () => {
  const [first, second] = SIX as [typeof SIX[number], typeof SIX[number]];
  const { html, screenshots } = await exported(withBlocks(block("full", [first, { ...second, before: null }], { mode: "side" })));
  const { window, document, asked } = await open(html);
  const viewer = document.querySelector('[data-evidence="screenshots"]')!;
  expect(viewer.querySelector<HTMLElement>(".shown.capped")!.style.getPropertyValue("--ratio")).toBe(String(40 / 30));
  const sheet = () => document.querySelector('[role="dialog"]');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  // jsdom loads no images, so the test says when each one has loaded.
  viewer.querySelector(`img[hidden][src="${screenshots.images[ref(0)]}"]`)!.dispatchEvent(new window.Event("load"));
  await settle();

  viewer.querySelector<HTMLButtonElement>('button[aria-label="Open View 0, before, at full size"]')!.click();
  await settle();
  expect(sources(sheet()!)).toEqual([screenshots.images[ref(0)]]);
  document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settle();
  expect(sheet()).toBeNull();
  viewer.querySelector(`img[hidden][src="${screenshots.images[ref(1)]}"]`)!.dispatchEvent(new window.Event("load"));
  await settle();
  await press(viewer, "Slider");
  await press(viewer, "Full size");
  expect(sources(sheet()!)).toEqual([screenshots.images[ref(1)]]);
  sheet()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
  await settle();

  const bytes = Buffer.from(screenshots.images[ref(1)]!.split(",")[1]!, "base64").length;
  expect(viewer.querySelector("[data-file]")!.textContent).toBe(`WEBP · ${Math.max(1, Math.round(bytes / 1000))} KB · ${ref(1).slice(0, 19)}`);

  viewer.querySelectorAll<HTMLButtonElement>(".thumb")[1]!.click();
  await settle();
  expect(viewer.querySelector(".alone.capped")).not.toBeNull();
  expect(asked).toEqual([]);
});

it("gives the size of the image in the file at full size, not of the wider one it was made from", async () => {
  const wide = { width: 1920, height: 1200 };
  const source = library();
  source.image.mockImplementation(async (of) => flat(wide.width, wide.height, [of === ref(0) ? 40 : 200, 80, 90, 255]));
  source.diff.mockResolvedValue({ diff: { beforeSize: wide, afterSize: wide, ...wide, changedPixels: 0, totalPixels: 1920 * 1200, areas: [] }, mask: PNG });
  const { html, screenshots } = await exported(withBlocks(block("wide", SIX.slice(0, 1), { mode: "side" })), source);
  expect(size(screenshots.images[ref(1)]!)).toEqual([1600, 1000]);
  const { window, document } = await open(html);
  const viewer = document.querySelector('[data-evidence="screenshots"]')!;
  viewer.querySelector(`img[hidden][src="${screenshots.images[ref(1)]}"]`)!.dispatchEvent(new window.Event("load"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await press(viewer, "Full size");
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(sheet.textContent).toContain("1600×1000");
  await press(sheet, "Actual size");
  expect(sheet.querySelector("img")!.style.width).toBe("1600px");
});

it("carries a ref and a pair used by two blocks once", async () => {
  const shared = SIX.slice(0, 1);
  const { html, screenshots, source } = await exported(withBlocks(block("first", shared), block("second", [...shared, { ...shared[0]!, id: "swap", before: ref(1), after: ref(0) }])));
  expect(source.image.mock.calls.map(([of]) => of)).toEqual([ref(0), ref(1)]);
  expect(source.diff.mock.calls).toEqual([[ref(0), ref(1)], [ref(1), ref(0)]]);
  for (const uri of Object.values(screenshots.images)) expect(html.split(uri)).toHaveLength(2);
  const { document } = await open(html);
  expect(document.querySelectorAll('[data-evidence="screenshots"]')).toHaveLength(2);
  expect(sources(document, "img.shot")).toEqual(Array(2).fill([screenshots.images[ref(0)], screenshots.images[ref(1)]]).flat());
});

it("names an image the library does not hold, and shows a new and a removed screen", async () => {
  const [first, second, third] = SIX as [typeof SIX[number], typeof SIX[number], typeof SIX[number]];
  const { html, source } = await exported(withBlocks(
    block("missing", [first]), block("new", [{ ...second, before: null }]), block("removed", [{ ...third, after: null }]),
  ), library([ref(0)]));
  expect(source.diff).not.toHaveBeenCalled();
  const { window, document } = await open(html);
  const [missing, added, removed] = [...document.querySelectorAll('[data-evidence="screenshots"]')] as [Element, Element, Element];
  // jsdom loads no images; a browser reports this address as one that failed.
  const gone = missing.querySelector('img[alt="View 0, before"]')!;
  expect(gone.getAttribute("src")).toBe("data:,");
  gone.dispatchEvent(new window.Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(missing.textContent).toContain("The before image is missing from the library");
  expect(missing.textContent).toContain("then export the review again.");
  expect(missing.textContent).toContain(ref(0));
  expect(added.textContent).toContain("New screen");
  expect(removed.textContent).toContain("Screen removed");
});

it("keeps text from the review out of the page's markup and scripts", async () => {
  const hostile = '</script><!--<script><img src=x onerror="alert(1)">';
  const { html } = await exported(withBlocks(block("hostile", [{ ...SIX[0]!, label: hostile }], { title: hostile, caption: hostile })));
  expect(html).not.toContain("<img src=x");
  const { document } = await open(html);
  expect(document.querySelectorAll('[onerror], img[src="x"]')).toHaveLength(0);
  expect(document.querySelectorAll("script")).toHaveLength(3);
  expect(document.querySelector('[data-evidence="screenshots"] .path')!.textContent).toBe(hostile);
});

it("leaves the library closed and the page without a viewer when the file shows no screenshots", async () => {
  const opened = vi.fn(async () => library());
  for (const input of [{ request: withBlocks() }, { request: withBlocks(block("other")), reportId: "build-health" }]) {
    const screenshots = await inlineScreenshots(input, opened);
    const { html } = renderExport({ ...input, decisions: DECISIONS, exportedAt: EXPORTED_AT, screenshots });
    expect(html.match(/<script/g)).toHaveLength(1);
  }
  expect(opened).not.toHaveBeenCalled();
});

it("closes the library when an image cannot be read", async () => {
  const source = library();
  source.image.mockRejectedValue(new Error("disk"));
  await expect(exported(withBlocks(block("broken")), source)).rejects.toThrow("disk");
  expect(source.close).toHaveBeenCalledTimes(1);
});

describe("the images", () => {
  it("are at most 1600 px wide and keep their shape; a narrower one keeps its size", async () => {
    expect(MAX_WIDTH).toBe(1600);
    expect(size(await webpUri(flat(3200, 500)))).toEqual([1600, 250]);
    expect(size(await webpUri(flat(1600, 90)))).toEqual([1600, 90]);
    expect(size(await webpUri(flat(39, 1700)))).toEqual([39, 1700]);
  });

  it("average the pixels they cover, weighted by opacity", () => {
    const wide = flat(3200, 2, [0, 0, 0, 255]);
    // Every other column is white, so each new pixel covers one of each.
    for (let at = 0; at < wide.data.length; at += 8) wide.data.fill(255, at, at + 3);
    expect([...shrink(wide).data.slice(0, 4)]).toEqual([128, 128, 128, 255]);
    // The white columns see-through: they make the result fainter, not lighter.
    for (let at = 0; at < wide.data.length; at += 8) wide.data[at + 3] = 0;
    expect([...shrink(wide).data.slice(0, 4)]).toEqual([0, 0, 0, 128]);
    const uneven = shrink(flat(2000, 3));
    expect([uneven.width, uneven.height, ...uneven.data.slice(-4)]).toEqual([1600, 2, 40, 120, 200, 255]);
  });
});

it("carries the filmstrip viewer without the app's tabs package", () => {
  // The package names itself in its errors. The shape tokens, which start with --uifn, are no part of it.
  expect(/@uifn\/|UIFN_/.test(screenshotScripts({ images: {}, diffs: {} }))).toBe(false);
});
