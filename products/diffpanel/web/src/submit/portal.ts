/**
 * Moves a modal layer to the end of the document body while it is mounted, out of any clipping or stacking ancestor,
 * and makes the rest of the page inert behind it. The page does not scroll meanwhile, and keeps the room of its scrollbar.
 */
export function portal(node: HTMLElement) {
  document.body.appendChild(node);
  const inerted = [...document.body.children].filter((element): element is HTMLElement =>
    element !== node && element instanceof HTMLElement && !element.inert);
  for (const element of inerted) element.inert = true;
  const { style, clientWidth } = document.documentElement;
  const { overflow, paddingRight } = style;
  const scrollbar = window.innerWidth - clientWidth;
  style.overflow = "hidden";
  if (scrollbar > 0) style.paddingRight = `${scrollbar}px`;
  return {
    destroy() {
      style.overflow = overflow;
      style.paddingRight = paddingRight;
      for (const element of inerted) element.inert = false;
      node.remove();
    },
  };
}
