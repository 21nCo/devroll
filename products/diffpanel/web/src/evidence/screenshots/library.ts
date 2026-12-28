import { COMPARE_MODES, daemonLinks, type CompareMode, type PairDiff, type ScreenshotLinks, type ScreenshotsEvidence } from "./compare/pair";

export type Shot = ScreenshotsEvidence["shots"][number];

export interface LibraryDiff extends PairDiff {
  beforeSize: { width: number; height: number };
  afterSize: { width: number; height: number };
}

/** What the viewer reads images and comparisons from: the local daemon, or the data an HTML export carries. */
export interface ScreenshotLibrary extends ScreenshotLinks {
  /** The comparison of a pair, or null when the pair has none. It rejects when asking again can still bring one. */
  diff: (before: string, after: string, signal: AbortSignal) => Promise<LibraryDiff | null>;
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

/**
 * One tab label per shot, no two the same. Shots that share a label are told apart by their state alone, or by theme,
 * state or size. Labels that still collide end in a number.
 */
export function tabLabels(shots: readonly Shot[]): string[] {
  const details: ((shot: Shot) => string | undefined)[] = [
    ({ theme }) => theme, ({ state }) => state, ({ viewport }) => `${viewport.width}×${viewport.height}`,
  ];
  const isOwnState = ({ state }: Shot) => !!state && shots.filter((other) => other.state === state || other.label === state).length === 1;
  const labels = shots.map((shot) => {
    const twins = shots.filter(({ label }) => label === shot.label);
    if (twins.length === 1) return shot.label;
    if (twins.every(isOwnState)) return shot.state!;
    const tell = details.find((detail) => twins.every(detail) && new Set(twins.map(detail)).size === twins.length);
    return `${shot.label} · ${(tell ?? shotDetails)(shot)}`;
  });
  const taken = new Set(labels);
  return labels.map((label, index) => {
    // The first shot whose own label this is keeps it, wherever it stands among the shots that were given an ending.
    const own = shots.findIndex((shot) => shot.label === label);
    if (index === (labels[own] === label ? own : labels.indexOf(label))) return label;
    let number = 2;
    while (taken.has(`${label} (${number})`)) number += 1;
    const distinct = `${label} (${number})`;
    taken.add(distinct);
    return distinct;
  });
}

/** Fetch one comparison. Without one, the individual sides still show. */
export async function loadDiff(before: string, after: string, signal: AbortSignal): Promise<LibraryDiff | null> {
  const response = await fetch(`/api/assets/diff.json?${new URLSearchParams({ before, after })}`, { signal });
  // Not in the library, or a pair it cannot compare: stored images never change, so neither does a 422.
  if (response.status === 404 || response.status === 422) return null;
  if (!response.ok) throw new Error("Screenshot comparison unavailable");
  return response.json();
}

export const daemonLibrary: ScreenshotLibrary = { ...daemonLinks, diff: loadDiff, retry: "reload the review" };
