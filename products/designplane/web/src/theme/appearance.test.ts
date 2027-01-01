import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_STORAGE_KEY, loadAppearance, parseAppearance, resolveThemeMode, saveAppearance } from "./appearance";

const firstPaint = readFileSync(`${import.meta.dirname}/../../public/assets/first-paint.js`, "utf8");

let systemDark = false;

beforeEach(() => {
  systemDark = false;
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && systemDark }));
});
afterEach(() => vi.unstubAllGlobals());

function paintFirst(): string | undefined {
  new Function(firstPaint)();
  return document.documentElement.dataset.theme;
}

describe("appearance", () => {
  it("treats anything unknown as following the system", () => {
    for (const value of ["sepia", "", null, undefined, 1, {}]) expect(parseAppearance(value)).toBe("system");
    expect(parseAppearance("dark")).toBe("dark");
  });

  it("resolves the system choice from the system scheme and lets Light and Dark override it", () => {
    expect(resolveThemeMode("system", false)).toBe("light");
    expect(resolveThemeMode("system", true)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
    expect(resolveThemeMode("dark", false)).toBe("dark");
  });

  it("stores Light and Dark and forgets the value for System", () => {
    saveAppearance("dark");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("dark");
    expect(loadAppearance()).toBe("dark");
    saveAppearance("system");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();
    expect(loadAppearance()).toBe("system");
  });

  it("follows the system when storage is blocked", () => {
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
    expect(loadAppearance(blocked)).toBe("system");
    expect(() => saveAppearance("dark", blocked)).not.toThrow();
  });

  it("paints the same theme before the app loads as the app resolves", () => {
    for (const stored of [null, "light", "dark", "sepia"]) {
      for (const dark of [false, true]) {
        localStorage.clear();
        if (stored !== null) localStorage.setItem(APPEARANCE_STORAGE_KEY, stored);
        systemDark = dark;
        expect(paintFirst()).toBe(resolveThemeMode(loadAppearance(), dark));
      }
    }
  });
});
