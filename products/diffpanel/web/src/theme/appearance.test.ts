import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance, followSystem, keepAppearance, readAppearance, storedAppearance } from "./appearance";

const web = `${import.meta.dirname}/../..`;
const firstPaint = readFileSync(`${web}/public/assets/first-paint.js`, "utf8");
const theme = () => document.documentElement.dataset.theme;

let systemDark = false;
const listeners = new Set<() => void>();
function setSystem(dark: boolean) {
  systemDark = dark;
  for (const listener of listeners) listener();
}

beforeEach(() => {
  systemDark = false;
  listeners.clear();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query === "(prefers-color-scheme: dark)" && systemDark; },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("appearance", () => {
  it("reads an unknown value as system", () => {
    for (const value of ["sepia", "", null, undefined, 1, {}]) expect(readAppearance(value)).toBe("system");
    localStorage.setItem("diffpanel:appearance", "sepia");
    expect(storedAppearance()).toBe("system");
  });

  it("follows the system live, and Light and Dark override it", () => {
    applyAppearance("system");
    const stop = followSystem();
    expect(theme()).toBe("light");
    setSystem(true);
    expect(theme()).toBe("dark");
    applyAppearance("light");
    expect(theme()).toBe("light");
    applyAppearance("dark");
    setSystem(false);
    expect(theme()).toBe("dark");
    applyAppearance("system");
    expect(theme()).toBe("light");
    stop();
    setSystem(true);
    expect(theme()).toBe("light");
  });

  it("still applies the choice when the browser blocks storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    expect(storedAppearance()).toBe("system");
    keepAppearance("dark");
    applyAppearance("dark");
    expect(theme()).toBe("dark");
    systemDark = true;
    delete document.documentElement.dataset.theme;
    new Function(firstPaint)();
    expect(theme()).toBe("dark");
  });
});

describe("first paint", () => {
  it("sets the same theme on the root as the app does", () => {
    for (const appearance of ["system", "light", "dark"] as const) {
      for (const dark of [false, true]) {
        systemDark = dark;
        keepAppearance(appearance);
        applyAppearance(appearance);
        const expected = theme();
        delete document.documentElement.dataset.theme;
        new Function(firstPaint)();
        expect(theme(), `${appearance}, system ${dark ? "dark" : "light"}`).toBe(expected);
      }
    }
  });

  it("runs from the page head as a blocking script, before the body and the app", () => {
    const html = readFileSync(`${web}/index.html`, "utf8");
    const script = html.indexOf('<script src="/assets/first-paint.js"></script>');
    expect(script).toBeGreaterThan(-1);
    expect(script).toBeLessThan(html.indexOf("</head>"));
  });
});
