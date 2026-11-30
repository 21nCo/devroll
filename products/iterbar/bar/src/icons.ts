import { BRAND_MARK_SHAPES, BRAND_MARK_VIEW_BOX } from "./brand-mark.js";
import { PHOSPHOR } from "./phosphor.js";

const SVG = "http://www.w3.org/2000/svg";

export type IconName = keyof typeof PHOSPHOR;

/**
 * An inline Phosphor icon (Light weight, as in the 21n apps; see scripts/phosphor-icons.mjs), drawn in
 * `currentColor`. The toolbar never loads a remote resource. Hidden from assistive technology.
 */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "glyph");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", PHOSPHOR[name]);
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

/**
 * The Iterbar mark, the stack monogram (as on iterbar.com): an "i" whose dot is the pin you drop and whose stem is two
 * variants, the back one faded and the front one solid. Its shapes come from the pinned Iterbar brand version
 * (scripts/brand-mark.mjs). Drawn in the accent fill's text colour, on the accent disc the stylesheet draws behind it.
 * Hidden from assistive technology; the logo button carries the name.
 */
export function logoMark(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", BRAND_MARK_VIEW_BOX);
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "logo-mark");
  for (const { tag, attrs } of BRAND_MARK_SHAPES) {
    const shape = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  return svg;
}
