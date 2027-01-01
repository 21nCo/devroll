// The owner's colour-scheme choice, kept in this browser. public/assets/first-paint.js resolves it the same way
// before the app's module runs.
export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = (typeof APPEARANCES)[number];
export type ThemeMode = "light" | "dark";

export const APPEARANCE_STORAGE_KEY = "designplane:appearance";
export const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Anything that is not a known choice follows the system. */
export function parseAppearance(value: unknown): Appearance {
  return value === "light" || value === "dark" ? value : "system";
}

export function resolveThemeMode(appearance: Appearance, systemDark: boolean): ThemeMode {
  if (appearance === "system") return systemDark ? "dark" : "light";
  return appearance;
}

export function loadAppearance(storage: Pick<Storage, "getItem"> | null = safeStorage()): Appearance {
  try {
    return parseAppearance(storage?.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return "system";
  }
}

/** `system` removes the stored value, so a later visit follows the system again. */
export function saveAppearance(appearance: Appearance, storage: Pick<Storage, "setItem" | "removeItem"> | null = safeStorage()): void {
  try {
    if (appearance === "system") storage?.removeItem(APPEARANCE_STORAGE_KEY);
    else storage?.setItem(APPEARANCE_STORAGE_KEY, appearance);
  } catch { /* Storage is blocked: the choice lasts for this visit. */ }
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
