import { describe, expect, it } from "vitest";
import { diagramThemeFor, watchDiagramTheme } from "./diagram-theme.js";

function body(...tokens: string[]) {
  const classes = new Set(tokens);
  return {
    classes,
    classList: { contains: (token: string) => classes.has(token) },
  };
}

describe("diagram theme", () => {
  it("keeps the neutral theme for light editors", () => {
    expect(diagramThemeFor(body("vscode-light").classList)).toBe("neutral");
    expect(diagramThemeFor(body().classList)).toBe("neutral");
  });

  it("uses the dark theme for dark and high-contrast editors", () => {
    expect(diagramThemeFor(body("vscode-dark").classList)).toBe("dark");
    expect(diagramThemeFor(body("vscode-high-contrast").classList)).toBe("dark");
  });

  it("keeps the neutral theme for high-contrast light editors", () => {
    expect(diagramThemeFor(body("vscode-high-contrast", "vscode-high-contrast-light").classList)).toBe("neutral");
  });

  it("reports a theme change when the body class changes and stops after disconnect", () => {
    const element = body("vscode-light");
    let notify = (): void => {};
    let disconnected = false;
    const seen: string[] = [];
    const stop = watchDiagramTheme(element, (theme) => seen.push(theme), (callback) => {
      notify = callback;
      return { observe: () => {}, disconnect: () => { disconnected = true; } };
    });
    notify();
    expect(seen).toEqual([]);
    element.classes.clear();
    element.classes.add("vscode-dark");
    notify();
    notify();
    element.classes.clear();
    element.classes.add("vscode-high-contrast");
    notify();
    element.classes.clear();
    element.classes.add("vscode-light");
    notify();
    expect(seen).toEqual(["dark", "neutral"]);
    stop();
    expect(disconnected).toBe(true);
  });
});
