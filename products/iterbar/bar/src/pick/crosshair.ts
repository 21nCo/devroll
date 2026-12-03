const CROSSHAIR_CSS = ":root, :root * { cursor: crosshair !important; }";
const crosshairs = new WeakMap<Document, { users: number; remove: () => void }>();

function attachCursorRule(document: Document, root: HTMLElement): () => void {
  const StyleSheet = document.defaultView?.CSSStyleSheet;
  if ("adoptedStyleSheets" in document && StyleSheet && "replaceSync" in StyleSheet.prototype) {
    // Constructed sheets also work on pages that disallow inline style elements.
    const sheet = new StyleSheet();
    sheet.replaceSync(CROSSHAIR_CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((entry) => entry !== sheet);
    };
  }

  const style = document.createElement("style");
  style.textContent = CROSSHAIR_CSS;
  (document.head ?? root).append(style);
  return () => style.remove();
}

function overrideRootCursor(root: HTMLElement): () => void {
  const { style } = root;
  const saved = style.getPropertyValue("cursor");
  const priority = style.getPropertyPriority("cursor");
  const hadStyle = root.hasAttribute("style");
  // The document's rule cannot override an important inline cursor on the root.
  style.setProperty("cursor", "crosshair", "important");
  return () => {
    if (style.getPropertyValue("cursor") !== "crosshair" || style.getPropertyPriority("cursor") !== "important") return;
    if (saved) style.setProperty("cursor", saved, priority);
    else style.removeProperty("cursor");
    if (!hadStyle && style.length === 0) root.removeAttribute("style");
  };
}

/** Shares a temporary document cursor between all bars that are actively picking. */
export function installCrosshair(document: Document): (() => void) | null {
  const root = document.documentElement;
  if (!root) return null;
  let state = crosshairs.get(document);
  if (!state) {
    const detachRule = attachCursorRule(document, root);
    const restoreRoot = overrideRootCursor(root);
    state = {
      users: 0,
      remove: () => {
        detachRule();
        restoreRoot();
      },
    };
    crosshairs.set(document, state);
  }
  const active = state;
  active.users++;
  return () => {
    if (--active.users !== 0) return;
    crosshairs.delete(document);
    active.remove();
  };
}
