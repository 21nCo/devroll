import { pairKey } from "../../evidence/screenshots/compare/pair";
import type { ImageProblem, LibraryDiff, ScreenshotLibrary, StoredImage } from "../../evidence/screenshots/library";
import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
import type { ExportScope } from "../model";

// The screenshots of an HTML export: which blocks the file shows, and the data their viewer runs on.

/** The images one file carries, each once however many blocks show it. Every address is a data URI. */
export interface InlineScreenshots {
  /** By ref. A ref the library could not give is left out. */
  images: Record<string, string>;
  /** By `pairKey` (evidence/screenshots/compare/pair.ts). A pair that has no comparison is left out. */
  diffs: Record<string, { diff: LibraryDiff; mask: string }>;
  /** The size and the turn of each image, by ref, as the library stores it. */
  stored?: Record<string, StoredImage>;
  /** Why a ref is left out of `images`, when the library does hold it. */
  problems?: Record<string, ImageProblem>;
  /** The size of each image's file by ref, only where the images are files beside the page. */
  bytes?: Record<string, number>;
}

/** What the page's script element holds. The images are in the page itself, where they show without scripts too. */
export type ScreenshotData = Omit<InlineScreenshots, "images">;

export const DATA_ID = "diffpanel-screenshots";

/** The context key under which `renderExport` hands the page its images. */
export const PAGE_IMAGES = Symbol("the images of an exported page");

export interface PageImages {
  screenshots: InlineScreenshots;
  /** The element that carries each image, by ref. The first place that shows an image carries it, later ones refer to it. */
  carriers: Map<string, string>;
}

export { pairKey };

/** The widest an exported image is, in pixels. A narrower one keeps its size. */
export const MAX_WIDTH = 1600;

/** The size at which a file carries an image of this size. */
export function carriedSize({ width, height }: { width: number; height: number }): { width: number; height: number } {
  if (width <= MAX_WIDTH) return { width, height };
  return { width: MAX_WIDTH, height: Math.max(1, Math.round((height * MAX_WIDTH) / width)) };
}

/** An address that never loads, so the viewer shows the image as missing. */
const MISSING = "data:,";

/** The images and comparisons of a file, as the app's own viewer reads them. */
export function exportLibrary({ images, diffs, stored = {}, problems = {}, bytes }: InlineScreenshots): ScreenshotLibrary {
  return {
    image: (ref) => images[ref] ?? MISSING,
    mask: (before, after) => diffs[pairKey(before, after)]?.mask ?? MISSING,
    diff: async (before, after) => diffs[pairKey(before, after)]?.diff ?? null,
    turned: (ref) => stored[ref]?.orientation ? stored[ref] : undefined,
    problem: (ref) => problems[ref],
    file: async (ref) => {
      const uri = images[ref];
      if (!uri) return null;
      // Beside the page, as `assets/image-1.webp`, or inside it.
      if (!uri.startsWith("data:")) return { type: `image/${uri.slice(uri.lastIndexOf(".") + 1)}`, bytes: bytes?.[ref] };
      const data = uri.slice(uri.indexOf(",") + 1).replace(/=+$/, "");
      return { type: uri.slice("data:".length, uri.indexOf(";")), bytes: Math.floor((data.length * 3) / 4) };
    },
    carried: carriedSize,
    retry: "export the review again",
  };
}

/** The screenshot blocks a file shows: those of the decisions it holds. */
export function screenshotBlocks({ decisions }: Pick<ExportScope, "decisions">): ScreenshotsEvidence[] {
  return decisions.flatMap((item) => (item.evidence ?? []).filter((entry) => entry.type === "screenshots"));
}
