/** Pan and zoom maths for the canvas. Screen points are relative to the canvas element's top-left corner. */

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}
/** Canvas point `p` is drawn at screen point `p * zoom + (x, y)`. */
export interface View { x: number; y: number; zoom: number }

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 2;
export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2] as const;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function screenToCanvas(view: View, point: Point): Point {
  return { x: (point.x - view.x) / view.zoom, y: (point.y - view.y) / view.zoom };
}

export function canvasToScreen(view: View, point: Point): Point {
  return { x: point.x * view.zoom + view.x, y: point.y * view.zoom + view.y };
}

export function panBy(view: View, dx: number, dy: number): View {
  return { ...view, x: view.x + dx, y: view.y + dy };
}

/** Changes the zoom and keeps the canvas point under `anchor` where it is on screen. */
export function zoomAbout(view: View, anchor: Point, zoom: number): View {
  const next = clampZoom(zoom);
  const ratio = next / view.zoom;
  return { zoom: next, x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio };
}

/** The zoom after a wheel or pinch step. A pinch arrives as small wheel deltas with the Control key set. */
export function wheelZoom(zoom: number, deltaY: number): number {
  const bounded = Math.max(-60, Math.min(60, deltaY));
  return clampZoom(zoom * Math.exp(-bounded * 0.01));
}

/** The next step up or down from the current zoom. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  const epsilon = 0.001;
  if (direction === 1) return ZOOM_STEPS.find((step) => step > zoom + epsilon) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((step) => step < zoom - epsilon) ?? MIN_ZOOM;
}

/** The view that shows `bounds` centred in the viewport with `padding` screen pixels around it, never above `maxZoom`. */
export function fitRect(bounds: Rect, viewport: Size, padding = 48, maxZoom = 1): View {
  const availableWidth = Math.max(1, viewport.width - padding * 2);
  const availableHeight = Math.max(1, viewport.height - padding * 2);
  const zoom = bounds.width <= 0 || bounds.height <= 0
    ? 1
    : clampZoom(Math.min(maxZoom, availableWidth / bounds.width, availableHeight / bounds.height));
  return {
    zoom,
    x: (viewport.width - bounds.width * zoom) / 2 - bounds.x * zoom,
    y: (viewport.height - bounds.height * zoom) / 2 - bounds.y * zoom,
  };
}

/** Like `fitRect`, but a rectangle taller than the viewport is shown from its top at a readable zoom. */
export function fitRectTop(bounds: Rect, viewport: Size, padding = 48, maxZoom = 1): View {
  const availableWidth = Math.max(1, viewport.width - padding * 2);
  const zoom = bounds.width <= 0 ? 1 : clampZoom(Math.min(maxZoom, availableWidth / bounds.width));
  const fitted = fitRect(bounds, viewport, padding, maxZoom);
  if (bounds.height * zoom <= Math.max(1, viewport.height - padding * 2)) return fitted;
  return { zoom, x: (viewport.width - bounds.width * zoom) / 2 - bounds.x * zoom, y: padding - bounds.y * zoom };
}

/** The part of the canvas the viewport shows. */
export function visibleRect(view: View, viewport: Size): Rect {
  const origin = screenToCanvas(view, { x: 0, y: 0 });
  return { ...origin, width: viewport.width / view.zoom, height: viewport.height / view.zoom };
}

export function expandRect(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2, height: rect.height + margin * 2 };
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function containsPoint(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function centre(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/** Distance between the centres of two rectangles. */
export function centreDistance(a: Rect, b: Rect): number {
  const first = centre(a);
  const second = centre(b);
  return Math.hypot(first.x - second.x, first.y - second.y);
}

export interface LiveOptions {
  /** Most iframes kept loaded at once. */
  limit: number;
  /** Screen pixels around the viewport inside which a tile loads. */
  nearMargin: number;
  /** How long a loaded tile outside that area stays loaded. */
  lingerMs: number;
}

export const DEFAULT_LIVE_OPTIONS: LiveOptions = { limit: 24, nearMargin: 600, lingerMs: 20_000 };

/**
 * Which tiles keep a loaded iframe. A tile loads when it comes near the viewport, stays for a while after it leaves,
 * and the tiles farthest from the viewport give way when more than the limit would be loaded.
 * `live` maps a loaded tile to the last time it was near; the result is the next such map.
 */
export function nextLiveTiles(
  tiles: readonly { id: string; rect: Rect }[],
  view: View,
  viewport: Size,
  live: ReadonlyMap<string, number>,
  now: number,
  options: LiveOptions = DEFAULT_LIVE_OPTIONS,
): Map<string, number> {
  const visible = visibleRect(view, viewport);
  const near = expandRect(visible, options.nearMargin / view.zoom);
  const candidates: { id: string; seen: number; distance: number }[] = [];
  for (const tile of tiles) {
    const isNear = rectsIntersect(tile.rect, near);
    const seen = isNear ? now : live.get(tile.id);
    if (seen === undefined || now - seen > options.lingerMs) continue;
    candidates.push({ id: tile.id, seen, distance: isNear ? centreDistance(tile.rect, visible) : Number.MAX_VALUE });
  }
  candidates.sort((a, b) => a.distance - b.distance || b.seen - a.seen);
  return new Map(candidates.slice(0, options.limit).map(({ id, seen }) => [id, seen]));
}
