import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Compare from "./Compare.svelte";
import OnionSkin from "./OnionSkin.svelte";
import { COMPARE_MODES, defaultMode, libraryPair, NARROW_WIDTH, type PairDiff } from "./pair";
import Slider from "./Slider.svelte";
import Toggle from "./Toggle.svelte";

// Synthetic pairs only: the repository is public.
const BEFORE = `sha256:${"a".repeat(64)}`;
const AFTER = `sha256:${"b".repeat(64)}`;
const BOXES = "M10 20h30v40h-30zM100 50h60v10h-60z";
const SUMMARY = "3.2% of pixels changed · 2 areas";

const diff: PairDiff = {
  width: 200, height: 100, changedPixels: 640, totalPixels: 20_000,
  areas: [{ x: 10, y: 20, width: 30, height: 40 }, { x: 100, y: 50, width: 60, height: 10 }],
};
const size = { width: 200, height: 100 };
const pair = libraryPair("Sample page", { ref: BEFORE, ...size }, { ref: AFTER, ...size }, diff);

const summary = (container: HTMLElement) => container.querySelector("[data-compare-summary]")!.textContent;
const boxes = (container: HTMLElement) => [...container.querySelectorAll("[data-boxes] path")].map((path) => path.getAttribute("d"));
const layer = (container: HTMLElement, side: "before" | "after") => container.querySelector<HTMLElement>(`[data-side="${side}"]`)!;
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const mode = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-compare]")!.dataset.compare;
/** The names of the images on show. One hidden by its layer has no role. */
const images = () => screen.getAllByRole("img").map((image) => image.getAttribute("alt"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([["Slider", Slider], ["Toggle", Toggle], ["Onion skin", OnionSkin]])("%s", (_name, Mode) => {
  it("states the summary, and overlays the boxes on both images while Mark changes is on", async () => {
    const { container } = render(Mode, { pair });
    expect(summary(container)).toBe(SUMMARY);
    expect(boxes(container)).toEqual([]);
    await fireEvent.click(button("Mark changes"));
    expect(boxes(container)).toEqual([BOXES, BOXES]);
    expect(button("Mark changes").getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(button("Mark changes"));
    expect(boxes(container)).toEqual([]);
  });

  it("marks nothing under the block's threshold", () => {
    const { container } = render(Mode, { pair, threshold: 5, marked: true });
    expect(summary(container)).toBe("No visible change");
    expect(boxes(container)).toEqual([]);
    expect(button("Mark changes").disabled).toBe(true);
  });
});

describe("Slider", () => {
  it("cuts the after image off at the divider, which follows the range", async () => {
    const { container } = render(Slider, { pair });
    const range = screen.getByRole<HTMLInputElement>("slider", { name: "Divider between before and after" });
    const divider = container.querySelector<HTMLElement>("[data-divider]")!;
    expect(images()).toEqual(["Sample page, before", "Sample page, after"]);
    expect(layer(container, "after").style.clipPath).toBe("inset(-2px -2px -2px 50%)");
    expect(divider.style.left).toBe("50%");
    await fireEvent.input(range, { target: { value: "20.5" } });
    expect(layer(container, "after").style.clipPath).toBe("inset(-2px -2px -2px 20.5%)");
    expect(layer(container, "before").style.clipPath).toBe("");
    expect(divider.style.left).toBe("20.5%");
    expect(range.getAttribute("aria-valuetext")).toBe("21% before");
  });
});

describe("Toggle", () => {
  it("shows one image at a time in the same place, and keeps the other loaded", async () => {
    const { container } = render(Toggle, { pair });
    expect(images()).toEqual(["Sample page, before"]);
    expect(button("Before").getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(button("After"));
    expect(images()).toEqual(["Sample page, after"]);
    expect(button("After").getAttribute("aria-pressed")).toBe("true");
    expect(button("Before").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelectorAll("img")).toHaveLength(2);
    await fireEvent.click(button("Before"));
    expect(images()).toEqual(["Sample page, before"]);
  });
});

describe("Onion skin", () => {
  it("fades the after image over the before image", async () => {
    const { container } = render(OnionSkin, { pair });
    const range = screen.getByRole<HTMLInputElement>("slider", { name: "Opacity of the after image" });
    expect(images()).toEqual(["Sample page, before", "Sample page, after"]);
    expect(layer(container, "after").style.opacity).toBe("0.5");
    for (const [value, opacity] of [["0", "0"], ["80", "0.8"], ["100", "1"]]) {
      await fireEvent.input(range, { target: { value } });
      expect(layer(container, "after").style.opacity).toBe(opacity);
      expect(layer(container, "before").style.opacity).toBe("");
    }
    expect(range.getAttribute("aria-valuetext")).toBe("100%");
  });
});

describe("mode choice", () => {
  /** jsdom lays nothing out, so the width of the place is set, and `resize` reports it as the browser would. */
  function setPlace(initial: number) {
    let width = initial;
    const reports = new Set<() => void>();
    vi.stubGlobal("ResizeObserver", class {
      #report: () => void;
      constructor(callback: () => void) { this.#report = callback; }
      observe(element: Element) {
        Object.defineProperty(element, "clientWidth", { get: () => width, configurable: true });
        reports.add(this.#report);
        this.#report();
      }
      disconnect() { reports.delete(this.#report); }
    });
    return async (next: number) => {
      width = next;
      for (const report of reports) report();
      await tick();
    };
  }

  it("defaults to Slider in a narrow place and to Side by side at full width", () => {
    expect(defaultMode(NARROW_WIDTH)).toBe("slider");
    expect(defaultMode(NARROW_WIDTH + 1)).toBe("side");
    expect(defaultMode(undefined)).toBe("side");
  });

  it("follows the width of its place until a mode is picked", async () => {
    const resize = setPlace(400);
    const { container } = render(Compare, { pair });
    await tick();
    expect(mode(container)).toBe("slider");
    expect(button("Slider").getAttribute("aria-pressed")).toBe("true");
    await resize(1200);
    expect(mode(container)).toBe("side");
    await fireEvent.click(button("Onion skin"));
    await resize(400);
    expect(mode(container)).toBe("onion");
  });

  it("takes the block's own mode over the default for the width", async () => {
    setPlace(400);
    const { container } = render(Compare, { pair, mode: "toggle" });
    await tick();
    expect(mode(container)).toBe("toggle");
  });

  it("offers all five modes, each with the same summary, and keeps Mark changes on between them", async () => {
    const { container } = render(Compare, { pair, marked: true });
    const choice = within(screen.getByRole("group", { name: "Compare mode" }));
    expect(choice.getAllByRole("button").map((item) => item.textContent)).toEqual(["Side by side", "Slider", "Toggle", "Onion skin", "Changes"]);
    for (const { id, label } of COMPARE_MODES) {
      await fireEvent.click(choice.getByRole("button", { name: label }));
      expect(mode(container)).toBe(id);
      expect(summary(container)).toBe(SUMMARY);
      expect(boxes(container)).toEqual(id === "diff" ? [BOXES] : [BOXES, BOXES]);
    }
  });
});
