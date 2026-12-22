import { expect, it, vi } from "vitest";

it("follows the system's colour scheme from the start", async () => {
  let dark = true;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query === "(prefers-color-scheme: dark)" && dark; },
    addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) => listeners.delete(listener),
  }));
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  localStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
  await import("./main");
  expect(document.documentElement.dataset.theme).toBe("dark");
  dark = false;
  for (const listener of listeners) listener({ matches: dark });
  expect(document.documentElement.dataset.theme).toBe("light");
});
