// The pixel comparison of the image library, without Node: the VS Code webview runs it on the images it shows.

/** The largest canvas, in pixels, a diff mask is computed for. Larger pairs are kept but not diffed. */
export const MAX_DIFF_PIXELS = 25_000_000;
/** The largest difference in one colour or alpha channel, out of 255, that still counts as the same pixel. */
export const DIFF_TOLERANCE = 8;

export interface PixelImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel. */
  data: ArrayLike<number>;
}

export interface PixelDiff {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  /** RGBA the size of the canvas: changed pixels opaque magenta, the rest transparent. */
  mask: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * Compares two images on one canvas as wide and as high as the larger of them. A pixel that only one image covers
 * counts as changed.
 */
export function comparePixels(before: PixelImage, after: PixelImage): PixelDiff {
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const mask = new Uint8ClampedArray(width * height * 4);
  let changedPixels = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inBefore = x < before.width && y < before.height;
      const inAfter = x < after.width && y < after.height;
      let changed = inBefore !== inAfter;
      if (!changed && inBefore) {
        const a = (y * before.width + x) * 4;
        const b = (y * after.width + x) * 4;
        // The colour under a pixel that is see-through in both images is never seen, and encoders rewrite it.
        const first = before.data[a + 3]! <= DIFF_TOLERANCE && after.data[b + 3]! <= DIFF_TOLERANCE ? 4 : 0;
        for (let channel = first; channel < 4; channel += 1) {
          if (Math.abs(before.data[a + channel]! - after.data[b + channel]!) > DIFF_TOLERANCE) { changed = true; break; }
        }
      }
      if (changed) {
        const at = (y * width + x) * 4;
        mask[at] = 255;
        mask[at + 2] = 128;
        mask[at + 3] = 255;
        changedPixels += 1;
      }
    }
  }
  return { width, height, changedPixels, totalPixels: width * height, mask };
}

/** A box around changed pixels, in pixels of the diff canvas. */
export interface DiffArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Changes in the same or touching squares of this many pixels per side count as one area. */
const AREA_CELL = 16;

/** The boxes around the changed pixels of a diff mask, top to bottom, then left to right. */
export function pixelAreas({ width, height, data }: PixelImage): DiffArea[] {
  const columns = Math.ceil(width / AREA_CELL);
  // The bounds of the changed pixels in each square that has any.
  const cells = new Map<number, { left: number; top: number; right: number; bottom: number }>();
  for (let y = 0; y < height; y += 1) {
    const rowStart = Math.floor(y / AREA_CELL) * columns;
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] === 0) continue;
      const key = rowStart + Math.floor(x / AREA_CELL);
      const cell = cells.get(key);
      if (!cell) cells.set(key, { left: x, top: y, right: x, bottom: y });
      else {
        cell.left = Math.min(cell.left, x);
        cell.right = Math.max(cell.right, x);
        cell.bottom = y;
      }
    }
  }
  const areas: DiffArea[] = [];
  for (const [start, first] of cells) {
    cells.delete(start);
    const box = { ...first };
    const queue = [start];
    for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
      const column = key % columns;
      for (const rowStep of [-1, 0, 1]) {
        for (const columnStep of [-1, 0, 1]) {
          if (column + columnStep < 0 || column + columnStep >= columns) continue;
          const next = key + rowStep * columns + columnStep;
          const cell = cells.get(next);
          if (!cell) continue;
          cells.delete(next);
          queue.push(next);
          box.left = Math.min(box.left, cell.left);
          box.top = Math.min(box.top, cell.top);
          box.right = Math.max(box.right, cell.right);
          box.bottom = Math.max(box.bottom, cell.bottom);
        }
      }
    }
    areas.push({ x: box.left, y: box.top, width: box.right - box.left + 1, height: box.bottom - box.top + 1 });
  }
  return areas.sort((a, b) => a.y - b.y || a.x - b.x);
}
