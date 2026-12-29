// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GeneratedReview } from "diffpanel";
import type { ScreenshotDiff } from "../screenshot-diff.js";
import { ReviewEvidence, ScreenshotStateContext, type ScreenshotState } from "./review-evidence.js";
import { LibraryImagesContext, Screenshots, useLibraryImages, type ScreenshotsBlock } from "./screenshots.js";

const [before, after] = ["a", "b"].map((digit) => `sha256:${digit.repeat(64)}`) as [string, string];
const block: ScreenshotsBlock = {
  type: "screenshots", id: "fake-block", title: "Fake settings page", for: { items: ["fake-item"] },
  shots: [{ id: "wide", label: "Desktop", viewport: { width: 1440, height: 900 }, before, after }],
};
const size = { width: 100, height: 50 };
const diff: ScreenshotDiff = { beforeSize: size, afterSize: size, ...size, changedPixels: 250, totalPixels: 5_000, areas: [{ x: 1, y: 2, width: 3, height: 4 }], mask: new ArrayBuffer(0) };

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("createImageBitmap", async () => ({}));
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly report: (entries: { contentRect: { width: number } }[]) => void) {}
    observe() { this.report([{ contentRect: { width: 1000 } }]); }
    disconnect() {}
  });
  localStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function show(compare: () => Promise<ScreenshotDiff | null>, shown = block): Promise<void> {
  const images = { uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true, compare };
  await act(async () => root.render(<LibraryImagesContext.Provider value={images}><Screenshots block={shown} /></LibraryImagesContext.Provider>));
}

const shownMode = () => document.querySelector("[data-compare]")?.getAttribute("data-compare");
const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
const choice = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(({ textContent }) => textContent === name)!;

it("switches and remembers the compare mode by click and by keyboard", async () => {
  await show(async () => diff);
  expect(shownMode()).toBe("side");
  await act(async () => choice("Toggle").click());
  expect(shownMode()).toBe("toggle");
  expect(choice("Toggle").getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem("diffpanel:screenshot-compare-mode")).toBe("toggle");

  await act(async () => choice("After").click());
  expect(choice("After").getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector<HTMLElement>('img[src="fake:before"]')!.closest<HTMLElement>(".shot-stack > div")!.style.visibility).toBe("hidden");

  // The arrows move along the choices, and Enter picks one.
  choice("Toggle").focus();
  await act(async () => press("ArrowRight"));
  await vi.waitFor(() => expect(document.activeElement).toBe(choice("Onion skin")));
  await act(async () => press("Enter"));
  expect(shownMode()).toBe("onion");
});

it("shows the library's result, and both images when it has none", async () => {
  await show(async () => diff);
  expect(document.querySelector("[data-compare-summary]")!.textContent).toBe("5% of pixels changed · 1 area");
  await act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
  await show(async () => null);
  expect(document.body.textContent).toContain("Comparison unavailable");
  expect(document.querySelectorAll("img")).toHaveLength(2);
});

it("picks a view of the row by click and by keyboard", async () => {
  const [wide] = block.shots;
  await show(async () => diff, { ...block, shots: [wide!, { ...wide!, id: "phone", label: "Phone" }, { ...wide!, id: "new", label: "New screen", before: null }] });
  const views = () => [...document.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Viewports and themes"] [role="radio"]')];
  const shown = () => views().map((view) => view.getAttribute("aria-checked"));
  expect(shown()).toEqual(["true", "false", "false"]);
  expect(views()[1]!.querySelector(".shot-thumbnail img")!.getAttribute("src")).toBe("fake:after");
  expect(views()[2]!.querySelector("small")!.textContent).toBe("New");
  await act(async () => views()[1]!.click());
  expect(shown()).toEqual(["false", "true", "false"]);

  views()[1]!.focus();
  await act(async () => press("ArrowRight"));
  await vi.waitFor(() => expect(document.activeElement).toBe(views()[2]));
  await act(async () => press("Enter"));
  expect(shown()).toEqual(["false", "false", "true"]);
});

it("gives each image one address, asks again only for missing ones, and frees those no longer shown", async () => {
  const live = new Set<string>();
  let made = 0;
  URL.createObjectURL = () => { const uri = `blob:fake-${made++}`; live.add(uri); return uri; };
  URL.revokeObjectURL = (uri) => { live.delete(uri); };
  const asked: { type: string; request: number; refs: string[] }[] = [];
  let images!: ReturnType<typeof useLibraryImages>;
  function Page({ review }: { review: GeneratedReview }): null {
    images = useLibraryImages(review, (message) => asked.push(message as typeof asked[number]));
    return null;
  }
  const open = (shots: object[]) => act(async () => root.render(<Page review={{ chapters: [{ visuals: [{ ...block, shots }] }] } as unknown as GeneratedReview} />));
  const answer = (request: number, refs: string[], done: boolean) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "images", request, images: Object.fromEntries(refs.map((ref) => [ref, new ArrayBuffer(1)])), done } }));
  });

  await open([{ before, after }]);
  expect(asked[0]!.refs).toEqual([before, after]);
  await answer(asked[0]!.request, [before], false);
  expect(images).toMatchObject({ uris: { [before]: "blob:fake-0" }, settled: false });
  await answer(asked[0]!.request, [], true);
  expect(images.settled).toBe(true);

  await open([{ before, after }]);
  expect(asked[1]!.refs).toEqual([after]);
  // An answer to an earlier request is not taken.
  await answer(asked[0]!.request, [after], true);
  expect(images).toMatchObject({ uris: { [before]: "blob:fake-0" }, settled: false });
  await answer(asked[1]!.request, [after], true);
  expect([...live]).toEqual(["blob:fake-0", "blob:fake-1"]);

  await open([{ before: null, after }]);
  expect(images).toMatchObject({ uris: { [after]: "blob:fake-1" }, settled: true });
  expect(asked).toHaveLength(2);
  expect([...live]).toEqual(["blob:fake-1"]);
  await act(async () => root.render(null));
  expect([...live]).toEqual([]);
});

const text = () => document.body.textContent!;
const moveDivider = (value: string) => act(async () => {
  const divider = document.querySelector<HTMLInputElement>('input[type="range"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(divider, value);
  divider.dispatchEvent(new Event("input", { bubbles: true }));
});
const dividers = () => [...document.querySelectorAll<HTMLInputElement>('input[type="range"]')].map(({ value }) => value);
const stripChoice = (name: string) => [...document.querySelectorAll<HTMLElement>(".shot-strip [role=radio]")].find(({ textContent }) => textContent!.includes(name))!;

/** Shows blocks with the images and answers given, as the page's context would. */
const showWith = (images: { uris: Record<string, string>; settled: boolean }, shown: ScreenshotsBlock) => act(async () => root.render(
  <LibraryImagesContext.Provider value={{ ...images, compare: async () => diff }}><Screenshots block={shown} /></LibraryImagesContext.Provider>,
));

it("keeps waiting for its own comparison when an answer from the library before arrives first", async () => {
  const asked: { type: string; request: number }[] = [];
  const review = { chapters: [{ visuals: [block] }] } as unknown as GeneratedReview;
  function Page(): React.JSX.Element {
    return <LibraryImagesContext.Provider value={useLibraryImages(review, (message) => asked.push(message as typeof asked[number]))}><Screenshots block={block} /></LibraryImagesContext.Provider>;
  }
  const receive = (data: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data })); });
  const last = (type: string) => asked.filter((message) => message.type === type).at(-1)!.request;
  const open = async () => {
    await act(async () => root.render(<Page />));
    await receive({ type: "images", request: last("resolveImages"), images: { [before]: "fake:before", [after]: "fake:after" }, done: true });
    return last("compareImages");
  };
  const old = await open();
  // The home setting changes: the page is loaded again and asks for the same pair.
  await act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
  const current = await open();

  await receive({ type: "comparison", request: old, before, after, diff: null });
  expect(text()).toContain("Loading screenshots…");
  expect(text()).not.toContain("Comparison unavailable");
  await receive({ type: "comparison", request: current, before, after, diff });
  expect(text()).toContain("5% of pixels changed");
});

it.each([{ list: "a file with one change", changes: 1 }, { list: "a file with several changes", changes: 2 }])("keeps blocks that share an ID apart in $list", async ({ changes }) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const items = Array.from({ length: changes }, (_, ordinal) => ({
    id: ordinal === 0 ? "fake-item" : `other-${ordinal}`, kind: "hunk" as const, filePath: "fake.ts", oldPath: null, status: "modified" as const, ordinal,
    oldStart: ordinal * 10 + 1, oldLines: 1, newStart: ordinal * 10 + 1, newLines: 1, patch: `@@ -1 +1 @@\n-old${ordinal}\n+new${ordinal}`, contentHash: `fake-${ordinal}`,
  }));
  const file = { id: "fake-file", filePath: "fake.ts", oldPath: null, status: "modified" as const, beforeBlob: "x", afterBlob: "y", additions: 1, deletions: 1, language: "typescript", size: 1, items };
  const one: ScreenshotsBlock = { ...block, mode: "slider", caption: "First fake caption" };
  const two: ScreenshotsBlock = { ...one, caption: "Second fake caption" };
  const list = (visuals: ScreenshotsBlock[]) => act(async () => root.render(
    <LibraryImagesContext.Provider value={{ uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true, compare: async () => diff }}>
      <ReviewEvidence matches={items.map((item) => ({ file, item }))} chapters={[]} visuals={visuals} onOpen={() => {}} onChapter={() => {}} />
    </LibraryImagesContext.Provider>,
  ));
  const captions = () => [...document.querySelectorAll(".shot-heading + p")].map(({ textContent }) => textContent);

  await list([one, two]);
  expect(captions()).toEqual(["First fake caption", "Second fake caption"]);
  expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toEqual([]);
  await moveDivider("23");
  expect(dividers()).toEqual(["23", "50"]);

  // An edit keeps the viewer of the block edited, and a removal that of the block left.
  await list([{ ...one, caption: "Edited fake caption" }, two]);
  expect(captions()).toEqual(["Edited fake caption", "Second fake caption"]);
  expect(dividers()).toEqual(["23", "50"]);
  await list([two]);
  expect(captions()).toEqual(["Second fake caption"]);
  expect(dividers()).toEqual(["50"]);
  await list([two, one]);
  expect(dividers()).toEqual(["50", "50"]);
  expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toEqual([]);
  errors.mockRestore();
});

it("does not call a side new or removed while its image is on the way", async () => {
  await showWith({ uris: { [before]: "fake:before" }, settled: false }, { ...block, shots: [{ ...block.shots[0]!, after }, { ...block.shots[0]!, id: "gone", label: "Old screen", before, after: null }] });
  // The image of the removed screen fails to load, which leaves the other view with one side missing and one pending.
  await act(async () => stripChoice("Old screen").click());
  await act(async () => { document.querySelector(".shot-side img")!.dispatchEvent(new Event("error")); });
  await act(async () => stripChoice("Desktop").click());
  expect(text()).toContain("The before image is missing from the library");
  expect(text()).toContain("Loading screenshots…");
  expect(text()).not.toContain("Screen removed");
  expect(text()).not.toContain("New screen");
});

it("shows a missing bridge result while the other ref is still pending", async () => {
  const shown = { ...block, shots: [block.shots[0]!, { ...block.shots[0]!, id: "gone", label: "Old screen", after: null }] };
  const review = { chapters: [{ visuals: [shown] }] } as unknown as GeneratedReview;
  const asked: { type: string; request: number }[] = [];
  function Page(): React.JSX.Element {
    const images = useLibraryImages(review, (message) => asked.push(message as typeof asked[number]));
    return <LibraryImagesContext.Provider value={images}><Screenshots block={shown} /></LibraryImagesContext.Provider>;
  }
  const receive = (data: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data })); });
  const latest = () => asked.filter(({ type }) => type === "resolveImages").at(-1)!.request;
  const missing = (request: number) => ({ type: "images", request, images: {}, missing: [before], done: false });

  await act(async () => root.render(<Page />));
  const first = latest();
  await receive(missing(first));
  expect(text()).toContain("The before image is missing from the library");
  expect(text()).toContain("Loading screenshots…");
  expect(stripChoice("Old screen").querySelector("small")?.textContent).toBe("Missing");
  expect(text()).not.toContain("New screen");
  expect(text()).not.toContain("Screen removed");

  await receive({ type: "images", request: first, images: { [after]: "fake:after" }, done: false });
  expect(text()).toContain("The before image is missing from the library");
  expect(document.querySelector('.shot-side img[src="fake:after"]')).not.toBeNull();

  await receive({ type: "libraryChanged" });
  const next = latest();
  expect(next).not.toBe(first);
  await receive(missing(first));
  expect(text()).toContain("Loading screenshots…");
  expect(text()).not.toContain("The before image is missing from the library");
  expect(stripChoice("Old screen").querySelector("small")).toBeNull();
});

it("says that a view is new or removed once the image it has is there", async () => {
  const [wide] = block.shots;
  const shown = { ...block, shots: [{ ...wide!, id: "new", label: "Added", before: null }, { ...wide!, id: "gone", label: "Dropped", after: null }] };
  const statuses = () => ["Added", "Dropped"].map((name) => stripChoice(name).querySelector("small")?.textContent);
  await showWith({ uris: {}, settled: false }, shown);
  expect(statuses()).toEqual([undefined, undefined]);
  await showWith({ uris: { [after]: "fake:after" }, settled: false }, shown);
  expect(statuses()).toEqual(["New", undefined]);
  await showWith({ uris: { [after]: "fake:after" }, settled: true }, shown);
  expect(statuses()).toEqual(["New", "Missing"]);
  await showWith({ uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true }, shown);
  expect(statuses()).toEqual(["New", "Removed"]);
});

it("waits for the current thumbnail to load before showing a new or removed badge", async () => {
  const [wide] = block.shots;
  const shown = { ...block, shots: [
    { ...wide!, id: "new", label: "Added", before: null },
    { ...wide!, id: "gone", label: "Dropped", after: null },
  ] };
  const badge = (name: string) => stripChoice(name).querySelector("span:not([hidden]) > small")?.textContent;
  const load = (name: string) => act(async () => {
    stripChoice(name).querySelector("img")!.dispatchEvent(new Event("load"));
  });
  await showWith({ uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true }, shown);
  expect(badge("Added")).toBeUndefined();
  expect(badge("Dropped")).toBeUndefined();
  await load("Added");
  expect(badge("Added")).toBe("New");
  expect(badge("Dropped")).toBeUndefined();
  await load("Dropped");
  expect(badge("Dropped")).toBe("Removed");

  await showWith({ uris: { [before]: "fake:before", [after]: "fake:replacement" }, settled: true }, shown);
  expect(badge("Added")).toBeUndefined();
  expect(badge("Dropped")).toBe("Removed");
  await load("Added");
  expect(badge("Added")).toBe("New");
});

it("keeps the divider where it is across views and modes, and starts a new block in the middle", async () => {
  const [wide] = block.shots;
  const shown: ScreenshotsBlock = { ...block, mode: "slider", shots: [wide!, { ...wide!, id: "phone", label: "Phone" }] };
  await show(async () => diff, shown);
  expect(dividers()).toEqual(["50"]);
  await moveDivider("23");
  expect(dividers()).toEqual(["23"]);
  await act(async () => stripChoice("Phone").click());
  expect(dividers()).toEqual(["23"]);
  expect(document.querySelector('input[type="range"]')!.getAttribute("aria-valuetext")).toBe("23% before");
  await act(async () => stripChoice("Desktop").click());
  expect(dividers()).toEqual(["23"]);
  await act(async () => choice("Toggle").click());
  await act(async () => choice("Slider").click());
  expect(dividers()).toEqual(["23"]);

  await act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
  await show(async () => diff, shown);
  expect(dividers()).toEqual(["50"]);
});

it("shows a review that was just opened as loading from its first render", async () => {
  const asked: { request: number }[] = [];
  const commits: string[] = [];
  const reviewOf = (shot: { before: string; after: string }) => {
    const shown = { ...block, shots: [{ ...block.shots[0]!, ...shot }] };
    return { shown, review: { chapters: [{ visuals: [shown] }] } as unknown as GeneratedReview };
  };
  function Page({ review, shown }: ReturnType<typeof reviewOf>): React.JSX.Element {
    const images = useLibraryImages(review, (message) => asked.push(message as typeof asked[number]));
    useLayoutEffect(() => { commits.push(text()); });
    return <LibraryImagesContext.Provider value={images}><Screenshots block={shown} /></LibraryImagesContext.Provider>;
  }
  const settle = () => act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "images", request: asked.at(-1)!.request, images: {}, done: true } })); });
  await act(async () => root.render(<Page {...reviewOf({ before, after })} />));
  await settle();
  expect(text()).toContain("The before image is missing from the library");

  commits.length = 0;
  const [otherBefore, otherAfter] = ["c", "d"].map((digit) => `sha256:${digit.repeat(64)}`) as [string, string];
  await act(async () => root.render(<Page {...reviewOf({ before: otherBefore, after: otherAfter })} />));
  expect(commits[0]).toContain("Loading screenshots…");
  expect(commits[0]).not.toContain("missing from the library");
  await settle();
  expect(text()).toContain("The before image is missing from the library");
  expect(text()).toContain(otherBefore);
});

it("keeps the selected viewport and ignores old image and comparison replies when the library changes in place", async () => {
  const wide = block.shots[0]!;
  const shown = { ...block, mode: "slider" as const, shots: [wide, { ...wide, id: "phone", label: "Phone", before: after, after: before }] };
  const review = { chapters: [{ visuals: [shown] }] } as unknown as GeneratedReview;
  const asked: { type: string; request: number }[] = [];
  const latest = (type: string) => asked.filter((message) => message.type === type).at(-1)!.request;
  function Page(): React.JSX.Element {
    const images = useLibraryImages(review, (message) => asked.push(message as typeof asked[number]));
    return <LibraryImagesContext.Provider value={images}><Screenshots block={shown} /></LibraryImagesContext.Provider>;
  }
  const receive = (data: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data })); });
  const addresses = (request: number, library: string) => receive({ type: "images", request, images: { [before]: `fake:${library}/before`, [after]: `fake:${library}/after` }, done: true });
  const comparison = (request: number, result: ScreenshotDiff | null) => receive({ type: "comparison", request, before: after, after: before, diff: result });

  await act(async () => root.render(<Page />));
  const firstImages = latest("resolveImages");
  await addresses(firstImages, "first");
  await act(async () => stripChoice("Phone").click());
  const firstComparison = latest("compareImages");
  await receive({ type: "libraryChanged" });
  expect(stripChoice("Phone").getAttribute("aria-checked")).toBe("true");
  const nextImages = latest("resolveImages");
  expect(nextImages).not.toBe(firstImages);
  await addresses(firstImages, "first");
  expect(document.querySelector("img")).toBeNull();
  await addresses(nextImages, "next");
  const nextComparison = latest("compareImages");
  expect(nextComparison).not.toBe(firstComparison);
  await comparison(firstComparison, null);
  expect(text()).toContain("Loading screenshots…");
  expect(text()).not.toContain("Comparison unavailable");
  await comparison(nextComparison, diff);
  expect(text()).toContain("5% of pixels changed");
  expect(document.querySelector(".shot-frame img")?.getAttribute("src")).toBe("fake:next/after");

  await receive({ type: "libraryChanged" });
  await addresses(latest("resolveImages"), "next");
  expect(latest("compareImages")).not.toBe(nextComparison);
  expect(text()).not.toContain("5% of pixels changed");
});

it("keeps each repeated block's divider across reordering and leaving and returning to a chapter", async () => {
  const first: ScreenshotsBlock = { ...block, mode: "slider", caption: "Repeated screen" };
  const other: ScreenshotsBlock = { ...first, caption: "Distinct screen" };
  const file = { id: "fake-file", filePath: "fake.ts", oldPath: null, status: "modified" as const, beforeBlob: "x", afterBlob: "y", additions: 1, deletions: 1, language: "typescript", size: 1, items: [] };
  const item = { id: "fake-item", kind: "hunk" as const, filePath: file.filePath, oldPath: null, status: "modified" as const, ordinal: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch: "@@ -1 +1 @@\n-old\n+new", contentHash: "fake" };
  const images = { uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true, compare: async () => diff };
  const state: ScreenshotState = new Map();
  const showChapter = (visuals: ScreenshotsBlock[], chapterId = "first-chapter", review = state) => act(async () => root.render(
    <ScreenshotStateContext.Provider value={review}>
      <LibraryImagesContext.Provider value={images}>
        <ReviewEvidence key={chapterId} chapterId={chapterId} matches={[{ file, item }]} chapters={[]} visuals={visuals} onOpen={() => {}} onChapter={() => {}} />
      </LibraryImagesContext.Provider>
    </ScreenshotStateContext.Provider>,
  ));

  await showChapter([first, first, other]);
  await moveDivider("23");
  expect(dividers()).toEqual(["23", "50", "50"]);
  await showChapter([other, first, first]);
  expect(dividers()).toEqual(["50", "23", "50"]);
  await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Browse all files")!.click());
  expect(dividers()).toEqual(["50", "23", "50"]);
  await showChapter([], "different-chapter");
  await showChapter([other, first, first]);
  expect(dividers()).toEqual(["50", "23", "50"]);
  await showChapter([other, first, first], "fresh-review", new Map());
  expect(dividers()).toEqual(["50", "50", "50"]);
});

it("restores the open pane and screenshot viewports when the editor replaces the Windows page", async () => {
  const wide = block.shots[0]!;
  const visuals = [
    { ...block, shots: [wide, { ...wide, id: "phone", label: "Phone" }] },
    { ...block, title: "Another screen", shots: [wide, { ...wide, id: "phone", label: "Phone" }] },
  ];
  const chapter = { id: "first", title: "First chapter", order: 1, summary: "", parentId: null, itemRefs: ["fake-item"], keyChanges: [], visuals };
  const item = { id: "fake-item", kind: "hunk", status: "modified", filePath: "fake.ts", ordinal: 0, oldStart: 1, newStart: 1, newLines: 1, patch: "@@ -1 +1 @@\n-old\n+new" };
  const run = {
    summary: { runId: "fake-run", reviewTitle: "Fake review", repositoryName: "fake", fileCount: 1, itemCount: 1, chapterCount: 1, status: "ready" },
    manifest: { files: [{ id: "fake-file", filePath: "fake.ts", status: "modified", additions: 1, deletions: 1, items: [item] }], omittedFiles: [] },
    review: { prologue: { focusAreas: [], complexity: { level: "low", reasoning: "" } }, chapters: [chapter] },
  };
  let saved: string | undefined;
  const asked: { type: string; request: number; before: string; after: string }[] = [];
  vi.stubGlobal("acquireVsCodeApi", () => ({
    postMessage: (request: typeof asked[number]) => asked.push(request),
    getState: () => saved && JSON.parse(saved),
    setState: (value: unknown) => { saved = JSON.stringify(value); },
  }));
  const container = document.getElementById("root")!;
  container.id = "test-root";
  const { App } = await import("./index.js");
  const receive = (data: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data })); });
  const select = (selectionId: string) => receive({ type: "selection", selectionId, payload: { run, chapter } });
  const latest = (type: string) => asked.filter((request) => request.type === type).at(-1)!;
  const answer = async (library: string) => {
    const images = latest("resolveImages");
    await receive({ type: "images", request: images.request, images: { [before]: `fake:${library}/before`, [after]: `fake:${library}/after` }, done: true });
    const comparison = latest("compareImages");
    await receive({ ...comparison, type: "comparison", diff: null });
  };
  const click = (label: string) => act(async () => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === label)!.click());
  const viewport = (name: string, index: number) => [...document.querySelectorAll<HTMLElement>(".shot-strip [role=radio]")].filter((radio) => radio.textContent?.includes(name))[index]!;
  const reload = async () => {
    await act(async () => root.unmount());
    asked.length = 0;
    root = createRoot(container);
    await act(async () => root.render(<App />));
    expect(asked.some(({ type }) => type === "ready")).toBe(true);
  };

  await act(async () => root.render(<App />));
  await select("original-selection");
  await click("Review overview");
  await answer("first");
  await act(async () => viewport("Phone", 0).click());
  expect(viewport("Phone", 0).getAttribute("aria-checked")).toBe("true");
  await reload();
  await select("original-selection");
  expect(document.querySelector("h1")?.textContent).toBe("Fake review");
  expect(viewport("Phone", 0).getAttribute("aria-checked")).toBe("true");
  expect(viewport("Desktop", 1).getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector("img")).toBeNull();
  await answer("replacement");
  expect(document.querySelector(".shot-sides img")?.getAttribute("src")).toBe("fake:replacement/before");
  expect(text()).toContain("Comparison unavailable");

  await click("All review files");
  await reload();
  await select("original-selection");
  expect(document.querySelector("h1")?.textContent).toBe("All review files");
  await reload();
  await select("new-selection");
  expect(document.querySelector("h1")?.textContent).toBe("First chapter");
  expect(viewport("Desktop", 0).getAttribute("aria-checked")).toBe("true");
});
