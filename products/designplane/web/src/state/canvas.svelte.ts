import { fitRect, fitRectTop, panBy, zoomAbout, type Point, type Rect, type Size, type View } from "../canvas/view";

const SETTLE_MS = 180;

/** The canvas camera. `moving` is true while it pans or zooms, so tiles can stop taking pointer input. */
export class CanvasState {
  view = $state.raw<View>({ x: 0, y: 0, zoom: 1 });
  viewport = $state.raw<Size>({ width: 0, height: 0 });
  moving = $state(false);
  movedByOwner = $state(false);

  #settle: ReturnType<typeof setTimeout> | null = null;

  #moved(): void {
    this.movedByOwner = true;
    this.moving = true;
    if (this.#settle !== null) clearTimeout(this.#settle);
    this.#settle = setTimeout(() => {
      this.#settle = null;
      this.moving = false;
    }, SETTLE_MS);
  }

  get centre(): Point {
    return { x: this.viewport.width / 2, y: this.viewport.height / 2 };
  }

  pan(dx: number, dy: number): void {
    this.view = panBy(this.view, dx, dy);
    this.#moved();
  }

  zoomAt(anchor: Point, zoom: number): void {
    this.view = zoomAbout(this.view, anchor, zoom);
    this.#moved();
  }

  fit(bounds: Rect): void {
    if (bounds.width <= 0 || bounds.height <= 0) return;
    this.view = fitRect(bounds, this.viewport);
  }

  /** Shows a tall rectangle from its top instead of shrinking it to fit. */
  show(bounds: Rect, cover = 0): void {
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const height = Math.max(1, this.viewport.height - cover);
    this.view = fitRectTop(bounds, { width: this.viewport.width, height });
  }

  dispose(): void {
    if (this.#settle !== null) clearTimeout(this.#settle);
  }
}
