import { pictureUrl } from "../../../lib/daemon";
import type { IconName } from "../../../shell/icons";
import { plural } from "../../../submit/model";
import type { Evidence } from "../../model";

// Pure helpers behind the compare modes: each mode draws one before/after pair and its stored diff, and keeps no state.

export type ScreenshotsEvidence = Extract<Evidence, { type: "screenshots" }>;

export type CompareMode = NonNullable<ScreenshotsEvidence["mode"]>;

export type CompareSide = "before" | "after";

/** Every compare mode, in the order the viewer chooses from. */
export const COMPARE_MODES = [
  { id: "side", label: "Side by side", icon: "columns" },
  { id: "slider", label: "Slider", icon: "sliders" },
  { id: "toggle", label: "Toggle", icon: "swap" },
  { id: "onion", label: "Onion skin", icon: "layers" },
  { id: "diff", label: "Changes", icon: "diffImage" },
] as const satisfies readonly { id: CompareMode; label: string; icon: IconName }[];

/** The widest place, in CSS pixels, that counts as narrow: where the review screen drops to one column too. */
export const NARROW_WIDTH = 720;

/** Side by side at full width, Slider in a narrow place. A width not measured yet counts as full. */
export function defaultMode(width: number | undefined): CompareMode {
  return width !== undefined && width <= NARROW_WIDTH ? "slider" : "side";
}

/** What `GET /api/assets/diff.json` answers, as far as the compare modes read it. Boxes are in pixels of the canvas. */
export interface PairDiff {
  /** The canvas both images were compared on, from their top left corners: as wide and as high as the larger of them. */
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  areas: readonly { x: number; y: number; width: number; height: number }[];
}

/** An image of the library: its ref, and the size in pixels the library recorded for it (`AssetRecord`). */
export interface LibraryImage {
  ref: string;
  width: number;
  height: number;
}

export interface PairImage {
  src: string;
  /** The size in pixels as the file stores them, which the canvas counts too. Not a size measured in the browser. */
  width: number;
  height: number;
}

export interface ScreenshotPair {
  /** What the pair shows, for the images' text alternatives. */
  label: string;
  before: PairImage;
  after: PairImage;
  /** The mask's address. It is the size of the canvas, with only the changed pixels filled in. */
  mask: string;
  diff: PairDiff;
}

/** Where the viewer's images come from: the address of a library image, and of the mask of a pair. */
export interface ScreenshotLinks {
  image: (ref: string) => string;
  mask: (before: string, after: string) => string;
}

/** Names a comparison by its two images, so shots that show the same two share it. */
export const pairKey = (before: string, after: string): string => `${before} ${after}`;

/** Two library images and their stored diff, with their addresses from `links`. */
export function linkedPair(links: ScreenshotLinks, label: string, before: LibraryImage, after: LibraryImage, diff: PairDiff): ScreenshotPair {
  const image = ({ ref, width, height }: LibraryImage): PairImage => ({ src: links.image(ref), width, height });
  return { label, before: image(before), after: image(after), mask: links.mask(before.ref, after.ref), diff };
}

/** The addresses `diffpanel serve` answers. */
export const daemonLinks: ScreenshotLinks = {
  image: (ref) => pictureUrl(`/api/assets/${encodeURIComponent(ref)}`),
  mask: (before, after) => pictureUrl(`/api/assets/diff?${new URLSearchParams({ before, after })}`),
};

/** The pair as `diffpanel serve` hands it out. */
export function libraryPair(label: string, before: LibraryImage, after: LibraryImage, diff: PairDiff): ScreenshotPair {
  return linkedPair(daemonLinks, label, before, after, diff);
}

/** Percent of pixels that must change before a pair counts as changed, unless its block sets `threshold`. */
export const DEFAULT_THRESHOLD = 0.05;

/** Whether enough pixels changed. A pair without a changed pixel never counts, also with a threshold of 0. */
export function isChanged(diff: PairDiff, threshold: ScreenshotsEvidence["threshold"] = DEFAULT_THRESHOLD): boolean {
  return diff.changedPixels > 0 && changedPercent(diff) >= threshold;
}

/** "3.2% of pixels changed · 2 areas", or "No visible change" under the threshold. */
export function compareSummary(diff: PairDiff, threshold?: ScreenshotsEvidence["threshold"]): string {
  if (!isChanged(diff, threshold)) return "No visible change";
  return `${percentText(changedPercent(diff))} of pixels changed · ${plural(diff.areas.length, "area")}`;
}

/** One SVG path with a box around each changed area, so a pair with thousands of areas is still one element. */
export function areaBoxes(diff: PairDiff): string {
  return diff.areas.map(({ x, y, width, height }) => `M${x} ${y}h${width}v${height}h${-width}z`).join("");
}

function changedPercent({ changedPixels, totalPixels }: PairDiff): number {
  return (changedPixels * 100) / totalPixels;
}

/** Two decimals under 1%, else one. Rounding never turns some change into 0% or a partial change into 100%. */
function percentText(percent: number): string {
  if (percent < 0.01) return "<0.01%";
  if (percent < 1) return `${Number(percent.toFixed(2))}%`;
  return `${percent < 100 ? Math.min(99.9, Number(percent.toFixed(1))) : 100}%`;
}
