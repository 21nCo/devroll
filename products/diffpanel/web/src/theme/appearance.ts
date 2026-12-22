// The page's colour scheme. The host settings hold the owner's choice; this browser keeps a copy so that
// public/assets/first-paint.js can apply it before the first paint, when the host has not answered yet.
export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = (typeof APPEARANCES)[number];

const STORAGE_KEY = "diffpanel:appearance";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** An unknown value reads as `system`. */
export function readAppearance(value: unknown): Appearance {
  return APPEARANCES.find((appearance) => appearance === value) ?? "system";
}

/** This browser's copy of the last appearance the host confirmed. */
export function storedAppearance(): Appearance {
  try {
    return readAppearance(localStorage.getItem(STORAGE_KEY));
  } catch {
    return "system";
  }
}

let current: Appearance | null = null;

function paint() {
  const appearance = current ?? storedAppearance();
  const systemDark = window.matchMedia?.(DARK_QUERY).matches ?? false;
  document.documentElement.dataset.theme = appearance === "system" ? (systemDark ? "dark" : "light") : appearance;
}

/** Shows an appearance now and, unless `keep` is false, keeps it for the next page load. */
export function applyAppearance(appearance: Appearance, { keep = true } = {}) {
  current = appearance;
  if (keep) {
    try {
      localStorage.setItem(STORAGE_KEY, appearance);
    } catch { /* Storage is blocked: the host settings still hold the choice. */ }
  }
  paint();
}

/** Repaints when the system switches between light and dark. Returns the function that stops it. */
export function followSystem(): () => void {
  const media = window.matchMedia(DARK_QUERY);
  media.addEventListener("change", paint);
  paint();
  return () => media.removeEventListener("change", paint);
}
