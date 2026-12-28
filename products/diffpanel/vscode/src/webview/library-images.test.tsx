// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GeneratedReview } from "diffpanel";
import { LibraryImagesContext, Screenshots, useLibraryImages, type LibraryImages, type ScreenshotsBlock } from "./screenshots.js";

const ref = (index: number) => `sha256:${index.toString(16).padStart(64, "0")}`;
const view = { viewport: { width: 1440, height: 900 } };
const block: ScreenshotsBlock = {
  type: "screenshots", id: "fake-block", title: "Fake settings page", for: { items: ["fake-item"] },
  shots: [{ ...view, id: "wide", label: "Desktop", before: ref(1), after: ref(2) }, { ...view, id: "phone", label: "Phone", before: ref(3), after: ref(4) }],
};
const size = { width: 100, height: 50 };
const diff = { beforeSize: size, afterSize: size, ...size, changedPixels: 250, totalPixels: 5_000, areas: [], mask: new ArrayBuffer(0) };

let root: Root;
let images: LibraryImages;
let posted: { type: string; request?: number; refs?: string[]; before?: string; after?: string }[];
let live: Set<string>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("createImageBitmap", async () => ({}));
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly report: (entries: { contentRect: { width: number } }[]) => void) {}
    observe() { this.report([{ contentRect: { width: 1000 } }]); }
    disconnect() {}
  });
  live = new Set();
  let made = 0;
  URL.createObjectURL = () => { const uri = `blob:fake-${made++}`; live.add(uri); return uri; };
  URL.revokeObjectURL = (uri) => { live.delete(uri); };
  posted = [];
  localStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

function Page({ review, listed }: { review: GeneratedReview; listed: boolean }): React.JSX.Element {
  images = useLibraryImages(review, (message) => posted.push(message as typeof posted[number]));
  return <LibraryImagesContext.Provider value={images}>{listed && <Screenshots block={block} />}</LibraryImagesContext.Provider>;
}

const show = (review: GeneratedReview, listed = true) => act(async () => root.render(<Page review={review} listed={listed} />));
const openReview = () => ({ chapters: [{ visuals: [block] }] }) as unknown as GeneratedReview;
const receive = (data: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data })); });
const asked = (type: string) => posted.filter((message) => message.type === type);
const giveImages = (refs: string[]) => receive({ type: "images", request: asked("resolveImages").at(-1)!.request, images: Object.fromEntries(refs.map((one) => [one, new ArrayBuffer(1)])), done: true });
const answerComparison = (before: string, after: string, answer: object | null = diff, request = asked("compareImages").filter((message) => message.before === before).at(-1)!.request) => receive({ type: "comparison", request, before, after, diff: answer });
const pick = (label: string) => act(async () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(({ textContent }) => textContent!.includes(label))!.click());
const text = () => document.body.textContent!;

it("asks for no second comparison when a view is shown again or the list is opened again", async () => {
  const review = openReview();
  await show(review);
  await giveImages([1, 2, 3, 4].map(ref));
  await answerComparison(ref(1), ref(2));
  await pick("Phone");
  await answerComparison(ref(3), ref(4));
  await pick("Desktop");
  expect(text()).toContain("5% of pixels changed");
  await show(review, false);
  await show(review);
  expect(text()).toContain("5% of pixels changed");
  expect(asked("compareImages").map(({ before }) => before)).toEqual([ref(1), ref(3)]);
});

it("shows an image that left the library as missing, frees it and compares again once it is back", async () => {
  const review = openReview();
  await show(review);
  await giveImages([1, 2, 3, 4].map(ref));
  await answerComparison(ref(1), ref(2));
  expect(live.size).toBe(4);

  await receive({ type: "imagesGone", refs: [ref(1)] });
  expect(text()).toContain("The before image is missing from the library");
  expect(text()).not.toContain("The after image is missing");
  expect(live.size).toBe(3);
  expect([...document.querySelectorAll("img")].every(({ src }) => live.has(src))).toBe(true);

  await show(openReview());
  expect(asked("resolveImages").at(-1)!.refs).toEqual([ref(1)]);
  await giveImages([ref(1)]);
  // The pair shown before has the freed address, so it is not shown while the new comparison is on its way.
  expect(text()).toContain("Loading screenshots…");
  // Neither is what the strip said about that pair.
  expect(text()).not.toContain("Changed");
  expect(asked("compareImages")).toHaveLength(2);
  await answerComparison(ref(1), ref(2));
  expect(text()).toContain("5% of pixels changed");
  expect([...document.querySelectorAll("img")].every(({ src }) => live.has(src))).toBe(true);
});

it("takes no late answer from before an image was gone for the comparison asked for since", async () => {
  await show(openReview());
  await giveImages([1, 2, 3, 4].map(ref));
  await receive({ type: "imagesGone", refs: [ref(1)] });
  await show(openReview());
  await giveImages([ref(1)]);
  const [early, late] = asked("compareImages");
  await answerComparison(ref(1), ref(2), null, early!.request);
  expect(text()).toContain("Loading screenshots…");
  await answerComparison(ref(1), ref(2), diff, late!.request);
  expect(text()).toContain("5% of pixels changed");
});

it("keeps the last 20 comparisons used, and no answer that there is none", async () => {
  await show(openReview(), false);
  const compare = async (index: number, answer: object | null = diff) => {
    const count = asked("compareImages").length;
    const result = images.compare(ref(index), ref(0));
    const wasAsked = asked("compareImages").length > count;
    if (wasAsked) await answerComparison(ref(index), ref(0), answer);
    await result;
    return wasAsked;
  };
  expect(await compare(1, null)).toBe(true);
  expect(await compare(1, null)).toBe(true);
  for (let index = 1; index <= 20; index += 1) expect(await compare(index)).toBe(true);
  expect(await compare(1)).toBe(false);
  expect(await compare(21)).toBe(true);
  expect(await compare(1)).toBe(false);
  expect(await compare(2)).toBe(true);
});
