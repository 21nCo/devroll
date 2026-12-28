import type { LibraryDiff } from "../../evidence/screenshots/library";
import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
import type { ExportScope } from "../model";

// The screenshots of an HTML export: which blocks the file shows, and the data their viewer runs on.

/** The images one file carries, each once however many blocks show it. Every address is a data URI. */
export interface InlineScreenshots {
  /** By ref. A ref the library could not give is left out. */
  images: Record<string, string>;
  /** By `pairKey`. A pair that has no comparison is left out. */
  diffs: Record<string, { diff: LibraryDiff; mask: string }>;
  /** The size of each image's file by ref, only where the images are files beside the page. */
  bytes?: Record<string, number>;
}

export const DATA_ID = "diffpanel-screenshots";

export const pairKey = (before: string, after: string): string => `${before} ${after}`;

/** The widest an exported image is, in pixels. A narrower one keeps its size. */
export const MAX_WIDTH = 1600;

/** The size at which a file carries an image of this size. */
export function carriedSize({ width, height }: { width: number; height: number }): { width: number; height: number } {
  if (width <= MAX_WIDTH) return { width, height };
  return { width: MAX_WIDTH, height: Math.max(1, Math.round((height * MAX_WIDTH) / width)) };
}

/** The screenshot blocks a file shows: those of the decisions it holds. */
export function screenshotBlocks({ decisions }: Pick<ExportScope, "decisions">): ScreenshotsEvidence[] {
  return decisions.flatMap((item) => (item.evidence ?? []).filter((entry) => entry.type === "screenshots"));
}
