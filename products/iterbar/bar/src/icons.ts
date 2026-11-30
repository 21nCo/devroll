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
 * variants, the back one faded and the front one solid. Drawn in the accent fill's text colour, on the accent disc the
 * stylesheet draws behind it. Hidden from assistive technology; the logo button carries the name.
 */
export function logoMark(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "logo-mark");
  const pin = document.createElementNS(SVG, "path");
  pin.setAttribute("d", "M16 5.5a4.5 4.5 0 0 1 4.5 4.5c0 2.6-2.4 4.4-4.5 6-2.1-1.6-4.5-3.4-4.5-6a4.5 4.5 0 0 1 4.5-4.5Z");
  pin.setAttribute("fill", "currentColor");
  // The back variant, faded, then the front one, solid.
  const back = stemVariant(17.5, 3.5);
  back.setAttribute("opacity", "0.45");
  svg.append(pin, back, stemVariant(22.5, 4));
  return svg;
}

/** One variant in the stack monogram's stem: a pill 5 units wide at `y`, in `currentColor`. */
function stemVariant(y: number, height: number): SVGRectElement {
  const variant = document.createElementNS(SVG, "rect");
  variant.setAttribute("x", "13.5");
  variant.setAttribute("y", String(y));
  variant.setAttribute("width", "5");
  variant.setAttribute("height", String(height));
  variant.setAttribute("rx", String(height / 2));
  variant.setAttribute("fill", "currentColor");
  return variant;
}
