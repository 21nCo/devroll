/**
 * Moves a modal layer to the end of the document body while it is mounted, out of any clipping or stacking ancestor,
 * and makes the rest of the page inert behind it.
 */
export function portal(node: HTMLElement) {
  document.body.appendChild(node);
  const inerted = [...document.body.children].filter((element): element is HTMLElement =>
    element !== node && element instanceof HTMLElement && !element.inert);
  for (const element of inerted) element.inert = true;
  return {
    destroy() {
      for (const element of inerted) element.inert = false;
      node.remove();
    },
  };
}
