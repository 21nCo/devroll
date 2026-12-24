import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Changes from "./Changes.svelte";
import frameSource from "./CompareFrame.svelte?raw";
import { areaBoxes, compareSummary, isChanged, libraryPair, type PairDiff } from "./pair";
import SideBySide from "./SideBySide.svelte";

// Synthetic pairs only: the repository is public.
const BEFORE = `sha256:${"a".repeat(64)}`;
const AFTER = `sha256:${"b".repeat(64)}`;
const BEFORE_URL = `/api/assets/sha256%3A${"a".repeat(64)}`;
const AFTER_URL = `/api/assets/sha256%3A${"b".repeat(64)}`;
const MASK_URL = `/api/assets/diff?before=sha256%3A${"a".repeat(64)}&after=sha256%3A${"b".repeat(64)}`;
const BOXES = "M10 20h30v40h-30zM100 50h60v10h-60z";

const diff = (extra: Partial<PairDiff> = {}): PairDiff => ({
  width: 200, height: 100, changedPixels: 640, totalPixels: 20_000,
  areas: [{ x: 10, y: 20, width: 30, height: 40 }, { x: 100, y: 50, width: 60, height: 10 }],
  ...extra,
});
/** 4 of 20,000 pixels is 0.02%, under the default threshold of 0.05%. */
const SLIGHT = { changedPixels: 4, areas: [{ x: 1, y: 2, width: 2, height: 2 }] };
const pair = (extra?: Partial<PairDiff>) => libraryPair("Sample page", BEFORE, AFTER, diff(extra));

const summary = (container: HTMLElement) => container.querySelector("[data-compare-summary]")!.textContent;
const boxes = (container: HTMLElement) => [...container.querySelectorAll("[data-boxes] path")].map((path) => path.getAttribute("d"));
const mark = () => screen.getByRole<HTMLButtonElement>("button", { name: "Mark changes" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("compare summary", () => {
  it("states the share of changed pixels and the number of areas", () => {
    expect(compareSummary(diff())).toBe("3.2% of pixels changed · 2 areas");
    expect(compareSummary(diff({ areas: diff().areas.slice(0, 1) }))).toBe("3.2% of pixels changed · 1 area");
  });

  it("counts a pair as changed from the default threshold of 0.05% on", () => {
    expect(compareSummary(diff(SLIGHT))).toBe("No visible change");
    expect(compareSummary(diff({ ...SLIGHT, changedPixels: 9 }))).toBe("No visible change");
    expect(compareSummary(diff({ ...SLIGHT, changedPixels: 10 }))).toBe("0.05% of pixels changed · 1 area");
  });

  it("takes a block's own threshold, and never calls an identical pair changed", () => {
    expect(isChanged(diff(), 5)).toBe(false);
    expect(compareSummary(diff(SLIGHT), 0.01)).toBe("0.02% of pixels changed · 1 area");
    expect(compareSummary(diff(SLIGHT), 0)).toBe("0.02% of pixels changed · 1 area");
    expect(compareSummary(diff({ changedPixels: 0, areas: [] }), 0)).toBe("No visible change");
  });

  it("never rounds a change to 0% or a partial change to 100%", () => {
    expect(compareSummary(diff({ changedPixels: 1, totalPixels: 1_000_000 }), 0)).toMatch(/^<0\.01% /);
    expect(compareSummary(diff({ changedPixels: 19_999 }))).toMatch(/^99\.9% /);
    expect(compareSummary(diff({ changedPixels: 20_000 }))).toMatch(/^100% /);
  });

  it("draws every area as a box in one path", () => {
    expect(areaBoxes(diff())).toBe(BOXES);
    expect(areaBoxes(diff({ areas: [] }))).toBe("");
  });
});

describe("Side by side", () => {
  it("shows both library images on the canvas of the pair, with the summary and no boxes", () => {
    const { container } = render(SideBySide, { pair: pair() });
    const before = screen.getByRole("img", { name: "Sample page, before" });
    expect(before.getAttribute("src")).toBe(BEFORE_URL);
    expect(screen.getByRole("img", { name: "Sample page, after" }).getAttribute("src")).toBe(AFTER_URL);
    expect(before.parentElement!.style.aspectRatio).toBe("200 / 100");
    expect(summary(container)).toBe("3.2% of pixels changed · 2 areas");
    expect(boxes(container)).toEqual([]);
    expect(mark().getAttribute("aria-pressed")).toBe("false");
  });

  it("overlays the boxes on both images while Mark changes is on", async () => {
    const { container } = render(SideBySide, { pair: pair() });
    await fireEvent.click(mark());
    expect(boxes(container)).toEqual([BOXES, BOXES]);
    expect(container.querySelector("[data-boxes]")!.getAttribute("viewBox")).toBe("0 0 200 100");
    expect(mark().getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(mark());
    expect(boxes(container)).toEqual([]);
  });

  it("keeps an image narrower than the canvas at its own share, so the boxes stay on its pixels", async () => {
    render(SideBySide, { pair: pair() });
    const before = screen.getByRole<HTMLImageElement>("img", { name: "Sample page, before" });
    Object.defineProperty(before, "naturalWidth", { value: 150 });
    await fireEvent.load(before);
    expect(before.style.width).toBe("75%");
    expect(screen.getByRole("img", { name: "Sample page, after" }).style.width).toBe("100%");
  });

  it("draws an image as its file stores it, also when the browser reports its size turned", async () => {
    // jsdom applies no EXIF orientation, so the rule is read from the source and the sizes Chromium reports are set.
    expect(frameSource).toMatch(/\.shot \{[^}]*image-orientation: none;/);
    render(SideBySide, { pair: pair() });
    const load = async (name: string, natural: [number, number], drawn: [number, number]) => {
      const image = screen.getByRole<HTMLImageElement>("img", { name });
      Object.defineProperty(image, "naturalWidth", { value: natural[0], configurable: true });
      Object.defineProperty(image, "naturalHeight", { value: natural[1], configurable: true });
      image.getBoundingClientRect = () => ({ width: drawn[0], height: drawn[1] }) as DOMRect;
      await fireEvent.load(image);
      return image.style.width;
    };
    // Both files store 150 x 100 pixels; only the first one's reported size has the sides swapped.
    expect(await load("Sample page, before", [100, 150], [300, 200])).toBe("75%");
    expect(await load("Sample page, after", [150, 100], [300, 200])).toBe("75%");
    // A nearly square image, stored as 101 x 100: drawn with sides that round to the same number, then with equal sides.
    expect(await load("Sample page, before", [101, 100], [30, 29.7])).toBe("50.5%");
    expect(await load("Sample page, before", [100, 101], [30, 29.7])).toBe("50.5%");
    expect(await load("Sample page, after", [101, 100], [30, 30])).toBe("50.5%");
  });

  it("takes the size from the decoded pixels when an EXIF resolution scales the natural size", async () => {
    // Chromium reports 75 x 50 for a file of 150 x 100 pixels tagged with 144 dpi, and 50 x 75 when it is also turned.
    let stored: { width: number; height: number } | undefined;
    const close = vi.fn();
    vi.stubGlobal("VideoFrame", class {
      visibleRect = stored;
      close = close;
      constructor() { if (!stored) throw new Error("no pixels"); }
    });
    render(SideBySide, { pair: pair() });
    const image = screen.getByRole<HTMLImageElement>("img", { name: "Sample page, before" });
    image.getBoundingClientRect = () => ({ width: 300, height: 200 }) as DOMRect;
    const load = async (width: number, height: number) => {
      Object.defineProperty(image, "naturalWidth", { value: width, configurable: true });
      Object.defineProperty(image, "naturalHeight", { value: height, configurable: true });
      await fireEvent.load(image);
      return image.style.width;
    };
    stored = { width: 150, height: 100 };
    expect(await load(75, 50)).toBe("75%");
    expect(await load(50, 75)).toBe("75%");
    expect(close).toHaveBeenCalledTimes(2);
    // An image without readable pixels keeps its natural size, not the size of the one before it.
    stored = undefined;
    expect(await load(120, 80)).toBe("60%");
  });

  it("marks nothing under the threshold, and follows a block's own threshold", async () => {
    const { container, rerender } = render(SideBySide, { pair: pair(SLIGHT), marked: true });
    expect(summary(container)).toBe("No visible change");
    expect(boxes(container)).toEqual([]);
    expect(mark().disabled).toBe(true);
    await rerender({ threshold: 0.01 });
    expect(summary(container)).toBe("0.02% of pixels changed · 1 area");
    expect(boxes(container)).toEqual(["M1 2h2v2h-2z", "M1 2h2v2h-2z"]);
    expect(mark().disabled).toBe(false);
  });
});

describe("Changes", () => {
  it("highlights the changed pixels over the after image, with boxes around the areas", () => {
    const { container } = render(Changes, { pair: pair() });
    expect(screen.getByRole("img", { name: "Sample page, after, with the changes highlighted" }).getAttribute("src")).toBe(AFTER_URL);
    expect(container.querySelector("[data-mask]")!.getAttribute("src")).toBe(MASK_URL);
    expect(boxes(container)).toEqual([BOXES]);
    expect(summary(container)).toBe("3.2% of pixels changed · 2 areas");
    expect(screen.queryByRole("button", { name: "Mark changes" })).toBeNull();
  });

  it("shows the plain after image under the threshold, and follows a block's own threshold", async () => {
    const { container, rerender } = render(Changes, { pair: pair(), threshold: 5 });
    expect(summary(container)).toBe("No visible change");
    expect(screen.getByRole("img", { name: "Sample page, after" })).toBeTruthy();
    expect(container.querySelector("[data-mask]")).toBeNull();
    expect(boxes(container)).toEqual([]);
    await rerender({ threshold: undefined });
    expect(summary(container)).toBe("3.2% of pixels changed · 2 areas");
    expect(container.querySelector("[data-mask]")).not.toBeNull();
  });
});
