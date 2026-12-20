import { describe, expect, it } from "vitest";
import { dark, darkOnly, light, parseDeclarations, SCHEME_INDEPENDENT, topLevelRules } from "./tokens";

// The light tokens as they stood on main before the dark scheme: none may change.
const BASE_LIGHT: Record<string, string> = {
  "--dp-bg": "hsl(0 0% 99%)",
  "--dp-surface": "hsl(0 0% 97%)",
  "--dp-sunken": "hsl(40 14% 95%)",
  "--dp-card": "#fff",
  "--dp-fg": "hsl(0 0% 20%)",
  "--dp-strong": "hsl(0 0% 9%)",
  "--dp-muted": "hsl(0 0% 42%)",
  "--dp-faint": "hsl(0 0% 42%)",
  "--dp-border": "hsl(45 17% 91%)",
  "--dp-border-strong": "hsl(45 8% 82%)",
  "--dp-hover": "hsl(0 0% 94%)",
  "--dp-accent": "hsl(239 55% 58%)",
  "--dp-accent-soft": "hsl(245 59% 94%)",
  "--dp-accent-fg": "hsl(0 0% 99%)",
  "--dp-ok": "hsl(151 66% 36%)",
  "--dp-ok-text": "hsl(151 66% 26%)",
  "--dp-ok-soft": "hsl(151 50% 93%)",
  "--dp-danger": "hsl(0 72% 56%)",
  "--dp-danger-text": "hsl(0 60% 44%)",
  "--dp-danger-soft": "hsl(0 80% 96%)",
  "--dp-warn": "rgb(196 128 30)",
  "--dp-warn-text": "rgb(150 92 20)",
  "--dp-warn-soft": "hsl(38 90% 94%)",
  "--dp-info-soft": "hsl(215 80% 95%)",
  "--dp-info-text": "hsl(215 60% 40%)",
  "--dp-later": "hsl(270 40% 52%)",
  "--dp-later-soft": "hsl(270 60% 96%)",
  "--dp-shadow": "0 10px 32px rgba(15, 20, 30, 0.12), 0 1px 3px rgba(15, 20, 30, 0.08)",
  "--dp-shadow-sm": "0 1px 2px rgba(15, 20, 30, 0.06)",
  "--dp-radius": "8px",
  "--dp-font": '"Twenty One Native", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--dp-mono": 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  "--dp-text-xs": "12px",
  "--dp-text-sm": "13px",
  "--dp-text": "14px",
};

// Tokens the dark scheme needed that main did not have; each light value is what the app uses today or, for a token
// nothing reads yet, the mockup's light value.
const NEW_TOKENS = [
  "--dp-add-bg", "--dp-add-fg", "--dp-del-bg", "--dp-del-fg", "--dp-diff-bar", "--dp-on-fill", "--dp-ok-border",
  "--dp-warn-border", "--dp-warn-strong", "--dp-highlight", "--dp-scrim", "--dp-toast-bg", "--dp-toast-fg",
  "--dp-stripe", "--dp-shadow-up", "--dp-drop",
];

describe("Diffpanel colour tokens", () => {
  it("keeps every light token from main at its value", () => {
    for (const [name, value] of Object.entries(BASE_LIGHT)) expect(light[name], name).toBe(value);
  });

  it("adds only the new tokens to the light scheme", () => {
    expect(Object.keys(light).sort()).toEqual([...Object.keys(BASE_LIGHT), ...NEW_TOKENS].sort());
  });

  it("gives the new tokens the light values the app uses today", () => {
    expect(light["--dp-scrim"]).toBe("rgb(15 20 30 / .28)");
    expect(light["--dp-on-fill"]).toBe("hsl(0 0% 100%)");
    expect(light["--dp-stripe"]).toBe("rgb(0 0 0 / .022)");
    expect(light["--dp-shadow-up"]).toBe("0 -10px 16px -12px rgba(15, 20, 30, .12)");
    expect(light["--dp-ok-border"]).toBe("hsl(151 40% 80%)");
    expect(light["--dp-diff-bar"]).toBe("0px");
  });

  it("gives every light token a dark value, and every dark token a light one", () => {
    const themed = Object.keys(light).filter((name) => !(SCHEME_INDEPENDENT as readonly string[]).includes(name));
    expect(themed.filter((name) => !(name in darkOnly))).toEqual([]);
    expect(Object.keys(darkOnly).filter((name) => !(name in light))).toEqual([]);
  });

  it("leaves the scheme-independent tokens to the light block", () => {
    for (const name of SCHEME_INDEPENDENT) {
      expect(name in darkOnly, name).toBe(false);
      expect(dark[name], name).toBe(light[name]);
    }
  });

  it("draws the coloured diff bar only in dark", () => {
    expect(light["--dp-diff-bar"]).toBe("0px");
    expect(dark["--dp-diff-bar"]).toBe("3px");
  });

  it("counts only rules that apply unconditionally", () => {
    const css = ':root { --dp-a: 1; } @media (prefers-color-scheme: dark) { :root[data-theme="dark"] { --dp-a: 2; } }';
    expect(topLevelRules(css)).toEqual([{ selector: ":root", body: " --dp-a: 1; " }]);
  });

  it("skips block-less at-rules", () => {
    const css = "@layer reset, components; :root { --dp-a: 1; }";
    expect(topLevelRules(css)).toEqual([{ selector: ":root", body: " --dp-a: 1; " }]);
  });

  it("reads a last declaration without a semicolon", () => {
    expect(parseDeclarations(" --dp-a: 1; --dp-b: 2 ")).toEqual({ "--dp-a": "1", "--dp-b": "2" });
  });
});
