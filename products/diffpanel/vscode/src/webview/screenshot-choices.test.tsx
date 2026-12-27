// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScreenshotDiff } from "../screenshot-diff.js";
import { LibraryImagesContext, Screenshots, type ScreenshotsBlock } from "./screenshots.js";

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

async function show(compare: () => Promise<ScreenshotDiff | null>): Promise<void> {
  const images = { uris: { [before]: "fake:before", [after]: "fake:after" }, settled: true, compare };
  await act(async () => root.render(<LibraryImagesContext.Provider value={images}><Screenshots block={block} /></LibraryImagesContext.Provider>));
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
