export type DiagramTheme = "neutral" | "dark";

type ClassSource = { contains(token: string): boolean };
type ThemeObserver = { observe(target: unknown, options: { attributes: true; attributeFilter: string[] }): void; disconnect(): void };

/** VS Code marks the webview body with `vscode-light`, `vscode-dark` or `vscode-high-contrast`; high-contrast light also carries `vscode-high-contrast-light`. */
export function diagramThemeFor(classes: ClassSource): DiagramTheme {
  if (classes.contains("vscode-dark")) return "dark";
  if (classes.contains("vscode-high-contrast") && !classes.contains("vscode-high-contrast-light")) return "dark";
  return "neutral";
}

/** Calls `onChange` with the new theme whenever the body class list moves between light and dark; returns a stop function. */
export function watchDiagramTheme(
  body: { classList: ClassSource },
  onChange: (theme: DiagramTheme) => void,
  createObserver: (callback: () => void) => ThemeObserver = (callback) => new MutationObserver(callback),
): () => void {
  let current = diagramThemeFor(body.classList);
  const observer = createObserver(() => {
    const next = diagramThemeFor(body.classList);
    if (next === current) return;
    current = next;
    onChange(next);
  });
  observer.observe(body, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}
