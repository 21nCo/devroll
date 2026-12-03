let nextScope = 0;

/** Installs a temporary cursor rule owned by one bar, without editing the page's cursor declarations. */
export function installCrosshair(document: Document): () => void {
  const root = document.documentElement;
  let attribute: string;
  do {
    attribute = `data-iterbar-picking-${++nextScope}`;
  } while (root.hasAttribute(attribute));

  const style = document.createElement("style");
  const scope = `:root[${attribute}]`;
  style.textContent = `${scope}, ${scope} * { cursor: crosshair !important; }`;
  root.setAttribute(attribute, "");
  (document.head ?? root).append(style);

  return () => {
    style.remove();
    if (root.getAttribute(attribute) === "") root.removeAttribute(attribute);
  };
}
