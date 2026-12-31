import { describe, expect, it } from "vitest";
import {
  canvasToScreen, clampZoom, fitRect, fitRectTop, MAX_ZOOM, MIN_ZOOM, nextLiveTiles, panBy, rectsIntersect, screenToCanvas, stepZoom,
  visibleRect, wheelZoom, zoomAbout, type Rect, type View,
} from "./view";

const viewport = { width: 1000, height: 800 };

describe("zoom", () => {
  it("stays between 10% and 200%", () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(9)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it("keeps the canvas point under the pointer where it is", () => {
    const view: View = { x: 120, y: -40, zoom: 0.5 };
    const pointer = { x: 300, y: 200 };
    const before = screenToCanvas(view, pointer);
    const next = zoomAbout(view, pointer, 1.25);
    expect(next.zoom).toBe(1.25);
    const after = canvasToScreen(next, before);
    expect(after.x).toBeCloseTo(pointer.x);
    expect(after.y).toBeCloseTo(pointer.y);
  });

  it("clamps a zoom about a point and still keeps the point", () => {
    const view: View = { x: 0, y: 0, zoom: 1.9 };
    const pointer = { x: 500, y: 400 };
    const before = screenToCanvas(view, pointer);
    const next = zoomAbout(view, pointer, 5);
    expect(next.zoom).toBe(MAX_ZOOM);
    expect(canvasToScreen(next, before).x).toBeCloseTo(pointer.x);
  });

  it("zooms in for a wheel up and out for a wheel down, within bounds", () => {
    expect(wheelZoom(1, -10)).toBeGreaterThan(1);
    expect(wheelZoom(1, 10)).toBeLessThan(1);
    expect(wheelZoom(MAX_ZOOM, -1000)).toBe(MAX_ZOOM);
    expect(wheelZoom(MIN_ZOOM, 1000)).toBe(MIN_ZOOM);
  });

  it("steps to the next stop in each direction", () => {
    expect(stepZoom(0.6, 1)).toBe(0.75);
    expect(stepZoom(0.6, -1)).toBe(0.5);
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(2, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(0.1, -1)).toBe(MIN_ZOOM);
  });
});

describe("pan and fit", () => {
  it("pans by screen pixels", () => {
    expect(panBy({ x: 10, y: 20, zoom: 0.5 }, 5, -5)).toEqual({ x: 15, y: 15, zoom: 0.5 });
  });

  it("fits a rectangle centred with padding, never above 100%", () => {
    const big: Rect = { x: 0, y: 0, width: 4000, height: 1000 };
    const fitted = fitRect(big, viewport, 50);
    expect(fitted.zoom).toBeCloseTo(900 / 4000);
    const topLeft = canvasToScreen(fitted, { x: 0, y: 0 });
    const bottomRight = canvasToScreen(fitted, { x: 4000, y: 1000 });
    expect(topLeft.x).toBeCloseTo(50);
    expect(viewport.width - bottomRight.x).toBeCloseTo(50);
    expect(topLeft.y).toBeCloseTo(viewport.height - bottomRight.y);

    const small = fitRect({ x: 100, y: 100, width: 200, height: 100 }, viewport);
    expect(small.zoom).toBe(1);
    expect(canvasToScreen(small, { x: 200, y: 150 })).toEqual({ x: 500, y: 400 });
  });

  it("does not go below the smallest zoom for a huge canvas", () => {
    expect(fitRect({ x: 0, y: 0, width: 1_000_000, height: 10 }, viewport).zoom).toBe(MIN_ZOOM);
  });

  it("shows a tall rectangle from its top at the width that fits", () => {
    const tall: Rect = { x: 0, y: 500, width: 450, height: 4000 };
    const shown = fitRectTop(tall, viewport, 50);
    expect(shown.zoom).toBe(1);
    expect(canvasToScreen(shown, { x: 0, y: 500 }).y).toBeCloseTo(50);
    expect(canvasToScreen(shown, { x: 225, y: 500 }).x).toBeCloseTo(500);
    // A rectangle that fits whole is centred as usual.
    expect(fitRectTop({ x: 0, y: 0, width: 400, height: 300 }, viewport)).toEqual(fitRect({ x: 0, y: 0, width: 400, height: 300 }, viewport));
  });

  it("keeps the header visible when a tall canvas is already at minimum zoom", () => {
    const bounds = { x: 0, y: 0, width: 3000, height: 10_000 };
    const shown = fitRectTop(bounds, { width: 312, height: 856 });
    expect(shown.zoom).toBe(MIN_ZOOM);
    expect(shown.y).toBe(48);
  });

  it("reports the part of the canvas on screen", () => {
    expect(visibleRect({ x: -100, y: 50, zoom: 0.5 }, viewport)).toEqual({ x: 200, y: -100, width: 2000, height: 1600 });
  });

  it("knows when rectangles touch", () => {
    const a = { x: 0, y: 0, width: 10, height: 10 };
    expect(rectsIntersect(a, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
    expect(rectsIntersect(a, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
  });
});

describe("lazy loading", () => {
  const options = { limit: 3, nearMargin: 100, lingerMs: 1000 };
  const view: View = { x: 0, y: 0, zoom: 1 };
  const column = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `t${index}`, rect: { x: 0, y: index * 500, width: 400, height: 400 } }));

  it("loads tiles near the viewport and not the far ones", () => {
    const live = nextLiveTiles(column(6), view, viewport, new Map(), 0, { ...options, limit: 24 });
    // The viewport shows y 0..800; with the margin, tiles starting at 0 and 500 are near, the one at 1000 is not.
    expect([...live.keys()]).toEqual(["t0", "t1"]);
  });

  it("scales the margin with the zoom so it stays the same on screen", () => {
    const live = nextLiveTiles(column(6), { x: 0, y: 0, zoom: 0.5 }, viewport, new Map(), 0, { ...options, limit: 24 });
    // At 50% the viewport shows y 0..1600 and the margin is 200 canvas pixels.
    expect([...live.keys()].sort()).toEqual(["t0", "t1", "t2", "t3"]);
  });

  it("keeps a tile for a while after it leaves, then drops it", () => {
    const tiles = column(6);
    const first = nextLiveTiles(tiles, view, viewport, new Map(), 0, { ...options, limit: 24 });
    const moved: View = { x: 0, y: -2000, zoom: 1 };
    const soon = nextLiveTiles(tiles, moved, viewport, first, 500, { ...options, limit: 24 });
    expect([...soon.keys()].sort()).toEqual(["t0", "t1", "t4", "t5"]);
    expect(soon.get("t0")).toBe(0);
    expect(soon.get("t4")).toBe(500);
    const later = nextLiveTiles(tiles, moved, viewport, soon, 1600, { ...options, limit: 24 });
    expect([...later.keys()].sort()).toEqual(["t4", "t5"]);
  });

  it("never keeps more than the limit, preferring tiles nearest the middle of the viewport", () => {
    const row = Array.from({ length: 6 }, (_, index) => ({ id: `r${index}`, rect: { x: index * 160, y: 300, width: 150, height: 200 } }));
    const live = nextLiveTiles(row, view, viewport, new Map(), 0, options);
    expect(live.size).toBe(3);
    expect([...live.keys()].sort()).toEqual(["r2", "r3", "r4"]);
  });

  it("gives up lingering tiles before near ones when over the limit", () => {
    const tiles = column(6);
    const first = nextLiveTiles(tiles, view, viewport, new Map(), 0, options);
    const moved: View = { x: 0, y: -2100, zoom: 1 };
    const next = nextLiveTiles(tiles, moved, viewport, first, 100, options);
    // t4 and t5 are near; one lingering tile fills the last place.
    expect(next.has("t4") && next.has("t5")).toBe(true);
    expect(next.size).toBe(3);
    expect(next.has("t0") || next.has("t1")).toBe(true);
  });
});
