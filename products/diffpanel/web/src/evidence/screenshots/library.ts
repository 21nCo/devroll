import { COMPARE_MODES, type CompareMode, type PairDiff, type ScreenshotsEvidence } from "./compare/pair";

export type Shot = ScreenshotsEvidence["shots"][number];

export interface LibraryDiff extends PairDiff {
  beforeSize: { width: number; height: number };
  afterSize: { width: number; height: number };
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

/** Fetch only the selected comparison. A missing diff still leaves the individual sides to show. */
export async function loadDiff(before: string, after: string, signal: AbortSignal): Promise<LibraryDiff | null> {
  const response = await fetch(`/api/assets/diff.json?${new URLSearchParams({ before, after })}`, { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Screenshot comparison unavailable");
  return response.json();
}
