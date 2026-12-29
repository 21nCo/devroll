import { COMPARE_MODES, daemonLinks, type CompareMode, type PairDiff, type ScreenshotLinks, type ScreenshotsEvidence } from "./compare/pair";

export type Shot = ScreenshotsEvidence["shots"][number];

export interface LibraryDiff extends PairDiff {
  beforeSize: { width: number; height: number };
  afterSize: { width: number; height: number };
}

/** An image as its file stores it. */
export interface StoredImage {
  width: number;
  height: number;
  /** The turn its EXIF data asks for, from 2 to 8. Absent when it is stored upright. */
  orientation?: number;
}

/** Why an image that the library holds cannot be shown: its data is damaged, or its file may not be read. */
export type ImageProblem = "unconverted" | "unreadable";

export interface ImageFile {
  /** A media type, such as `image/png`. */
  type: string;
  bytes?: number;
}

/** What the viewer reads images and comparisons from: the local daemon, or the data an HTML export carries. */
export interface ScreenshotLibrary extends ScreenshotLinks {
  /** The comparison of a pair, or null when the pair has none. It rejects when asking again can still bring one. */
  diff: (before: string, after: string, signal: AbortSignal) => Promise<LibraryDiff | null>;
  /** The stored form of an image that does not turn itself upright, as the images of an export do not. */
  turned?: (ref: string) => StoredImage | undefined;
  /** Why an image cannot be shown, when it is not missing. */
  problem?: (ref: string) => ImageProblem | undefined;
  /** The file type of an image and, when it can be told, its size in bytes. Asked for once the image has loaded. */
  file: (ref: string) => Promise<ImageFile | null>;
  /** The size of the image it gives for one recorded at `size`. Left out where it gives the recorded image itself. */
  carried?: (size: LibraryDiff["beforeSize"]) => LibraryDiff["beforeSize"];
  /** What brings a missing image back once it is in the library, as the end of a sentence. */
  retry: string;
}

const MODE_KEY = "diffpanel:screenshot-compare-mode";

export function rememberedMode(): CompareMode | undefined {
  try {
    const value = localStorage.getItem(MODE_KEY);
    return COMPARE_MODES.find(({ id }) => id === value)?.id;
  } catch {
    return undefined;
  }
}

export function rememberMode(mode: CompareMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch { /* The current block can still keep the choice when storage is blocked. */ }
}

export function shotKey({ id, before, after }: Shot): string {
  return JSON.stringify([id, before, after]);
}

export function shotDetails({ viewport, theme, state }: Shot): string {
  return [`${viewport.width}×${viewport.height}`, theme, state].filter(Boolean).join(" · ");
}

/** "PNG · 153 KB · sha256:756983ad91df": what is known of an image's file, and the start of its ref. */
export function fileDetails(ref: string, file: ImageFile | undefined): string {
  const size = file?.bytes === undefined ? undefined
    : file.bytes >= 999_500 ? `${(file.bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(file.bytes / 1000))} KB`;
  return [file?.type.replace(/^image\//, "").toUpperCase(), size, ref.slice(0, "sha256:".length + 12)].filter(Boolean).join(" · ");
}

/** Labels for the full-size filmstrip viewer. A shared label takes the shot's state, theme or dimensions into account. */
export function shotLabels(shots: readonly Shot[]): string[] {
  const details: ((shot: Shot) => string | undefined)[] = [
    ({ theme }) => theme, ({ state }) => state, ({ viewport }) => `${viewport.width}×${viewport.height}`,
  ];
  const isOwnState = ({ state }: Shot) => !!state && shots.filter((other) => other.state === state || other.label === state).length === 1;
  return shots.map((shot) => {
    const twins = shots.filter(({ label }) => label === shot.label);
    if (twins.length === 1) return shot.label;
    if (twins.every(isOwnState)) return shot.state!;
    const tell = details.find((detail) => twins.every(detail) && new Set(twins.map(detail)).size === twins.length);
    return `${shot.label} · ${(tell ?? shotDetails)(shot)}`;
  });
}

/** Give labels that still collide a distinct trailing number in the tabbed viewer. */
export function tabLabels(shots: readonly Shot[]): string[] {
  const labels = shotLabels(shots);
  // HTML collapses ASCII whitespace in tab labels. Preserve the author's text but compare what is rendered.
  const display = (label: string) => label.replace(/[ \t\n\f\r]+/g, " ").replace(/^ | $/g, "");
  const rendered = labels.map(display);
  const taken = new Set(rendered);
  return labels.map((label, index) => {
    // The first shot whose own label this is keeps it, wherever it stands among the shots that were given an ending.
    const shown = display(label);
    const own = shots.findIndex((shot, at) => display(shot.label) === shown && rendered[at] === shown);
    if (index === (own < 0 ? rendered.indexOf(shown) : own)) return label;
    let number = 2;
    while (taken.has(`${shown} (${number})`)) number += 1;
    const distinct = `${label} (${number})`;
    taken.add(display(distinct));
    return distinct;
  });
}

/** Fetch one comparison. Without one, the individual sides still show. */
export async function loadDiff(before: string, after: string, signal: AbortSignal): Promise<LibraryDiff | null> {
  const response = await fetch(`/api/assets/diff.json?${new URLSearchParams({ before, after })}`, { signal });
  if (response.status === 404) return null;
  // A pair over the pixel limit cannot change, but damaged files can be repaired.
  if (response.status === 422 && (await response.json().catch(() => null))?.error?.code === "diff_too_large") return null;
  if (!response.ok) throw new Error("Screenshot comparison unavailable");
  return response.json();
}

/** Reads the type and size from the headers the daemon sends with the image, and leaves the image itself unread. */
export async function loadFile(ref: string): Promise<ImageFile | null> {
  const response = await fetch(daemonLinks.image(ref));
  void response.body?.cancel().catch(() => { /* The headers are here, whatever becomes of the rest. */ });
  const type = response.headers.get("content-type");
  if (!response.ok || !type) return null;
  const length = response.headers.get("content-length");
  return { type, bytes: length === null ? undefined : Number(length) };
}

export const daemonLibrary: ScreenshotLibrary = { ...daemonLinks, diff: loadDiff, file: loadFile, retry: "reload the review" };
