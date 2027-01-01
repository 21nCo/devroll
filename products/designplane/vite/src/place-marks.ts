/**
 * Measures the pictures and the marked elements of a plugin's page, for the marks the canvas draws above it. It runs
 * in the outer page and only reads: the plugin's page needs no script and gets no mark of its own.
 * Browser code: it imports nothing but types and its limits.
 */
import type { PageInputMessage } from "@designplane/core";
import { LIMITS } from "./page-input.js";

type MarksMessage = Extract<PageInputMessage, { type: "marks" }>;
type Part = MarksMessage["parts"][number];
type Corners = Part["corners"];
interface Box { left: number; top: number; right: number; bottom: number }

/** How many elements around a picture are looked at for one that cuts it. */
const CLIMB = 8;
const TAGS = ["end", "beside", "above", "none"] as const;
const SAME = 0.5;

const round = (value: number): number => Math.round(value * 100) / 100;
const styleOf = (element: Element): CSSStyleDeclaration => element.ownerDocument.defaultView!.getComputedStyle(element);
const boxOf = (element: Element): Box => element.getBoundingClientRect();

/** The corner radii as they are drawn, from the upper left one round to the lower left one. */
function cornersOf(style: CSSStyleDeclaration, { left, top, right, bottom }: Box): Corners {
  const width = right - left, height = bottom - top;
  const [a = 0, b = 0, c = 0, d = 0] = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius]
    .map((radius) => (parseFloat(radius) || 0) * (radius.includes("%") ? Math.min(width, height) / 100 : 1));
  // Radii that do not fit beside each other are all made smaller alike.
  const scale = Math.min(1, width / (a + b), width / (c + d), height / (a + d), height / (b + c));
  return [round(a * scale), round(b * scale), round(c * scale), round(d * scale)];
}

/** The whole picture, also what `object-fit` leaves outside its element. */
function drawnBox(image: HTMLImageElement, style: CSSStyleDeclaration): Box {
  const box = boxOf(image);
  const width = box.right - box.left, height = box.bottom - box.top;
  const across = width / image.naturalWidth, down = height / image.naturalHeight;
  const contain = Math.min(across, down);
  const scale = { cover: Math.max(across, down), contain, none: 1, "scale-down": Math.min(1, contain) }[style.objectFit];
  if (scale === undefined || !Number.isFinite(across + down)) return box;
  const [x = "50%", y = "50%"] = style.objectPosition.split(" ");
  const start = (position: string, free: number) => (position.endsWith("%") ? free * parseFloat(position) / 100 : parseFloat(position)) || 0;
  const left = box.left + start(x, width - image.naturalWidth * scale), top = box.top + start(y, height - image.naturalHeight * scale);
  return { left, top, right: left + image.naturalWidth * scale, bottom: top + image.naturalHeight * scale };
}

/** The part of a picture that its element and the boxes around it show, with the corners they give it. */
function shownPicture(image: HTMLImageElement): { box: Box; corners: Corners; cut: Corners } {
  const own = styleOf(image);
  const drawn = drawnBox(image, own);
  let box = drawn;
  let corners: Corners = [0, 0, 0, 0];
  const within = (clip: Box, radii: Corners, always: boolean) => {
    // A box cuts a picture that fills it. One that only ends a longer page, as a list does, cuts nothing off the picture.
    const across = always || (box.left <= clip.left + SAME && box.right >= clip.right - SAME);
    const down = always || (box.top <= clip.top + SAME && box.bottom >= clip.bottom - SAME);
    box = {
      left: across ? Math.max(box.left, clip.left) : box.left, right: across ? Math.min(box.right, clip.right) : box.right,
      top: down ? Math.max(box.top, clip.top) : box.top, bottom: down ? Math.min(box.bottom, clip.bottom) : box.bottom,
    };
    const near = (x: "left" | "right", y: "top" | "bottom") => Math.abs(box[x] - clip[x]) <= SAME && Math.abs(box[y] - clip[y]) <= SAME;
    const touches = [near("left", "top"), near("right", "top"), near("right", "bottom"), near("left", "bottom")];
    corners = corners.map((radius, index) => (touches[index] ? Math.max(radius, radii[index]!) : radius)) as Corners;
  };
  const outside = boxOf(image);
  within(outside, cornersOf(own, outside), true);
  let around = image.parentElement;
  for (let step = 0; step < CLIMB && around !== null && around !== image.ownerDocument.body; step += 1, around = around.parentElement) {
    const style = styleOf(around);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const outer = boxOf(around);
    const border = { left: parseFloat(style.borderLeftWidth) || 0, top: parseFloat(style.borderTopWidth) || 0, right: parseFloat(style.borderRightWidth) || 0, bottom: parseFloat(style.borderBottomWidth) || 0 };
    const inner = { left: outer.left + border.left, top: outer.top + border.top, right: outer.right - border.right, bottom: outer.bottom - border.bottom };
    const [a, b, c, d] = cornersOf(style, outer);
    within(inner, [
      Math.max(0, a - Math.max(border.left, border.top)), Math.max(0, b - Math.max(border.right, border.top)),
      Math.max(0, c - Math.max(border.right, border.bottom)), Math.max(0, d - Math.max(border.left, border.bottom)),
    ], false);
  }
  const width = drawn.right - drawn.left, height = drawn.bottom - drawn.top;
  const share = (part: number, whole: number) => (whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0);
  return { box, corners, cut: [share(box.top - drawn.top, height), share(drawn.right - box.right, width), share(drawn.bottom - box.bottom, height), share(box.left - drawn.left, width)] };
}

const sensible = (value: number): boolean => Number.isFinite(value) && Math.abs(value) <= LIMITS.x;

/** The box as a message has it; null for one that is not to be seen in the window, or has a size without sense. */
function placed({ left, top, right, bottom }: Box, view: Window): Pick<Part, "x" | "y" | "width" | "height"> | null {
  const x = round(left), y = round(top), width = round(right - left), height = round(bottom - top);
  if (![x, y, width, height].every(sensible) || width <= 0 || height <= 0) return null;
  return right <= 0 || bottom <= 0 || left >= view.innerWidth || top >= view.innerHeight ? null : { x, y, width, height };
}

/** Every picture of the brand and every element with `data-covers`, in the page's order, up to the limit. */
export function measureMarks(page: Document): Part[] {
  const view = page.defaultView;
  if (view === null) return [];
  const parts: Part[] = [];
  const framed = new Set<Element>();
  for (const element of page.querySelectorAll<HTMLElement>("img[data-asset], [data-covers]")) {
    if (parts.length >= LIMITS.parts) break;
    if (framed.has(element)) continue;
    const covers = element.hasAttribute("data-covers");
    const inside = element.localName === "img" ? [element] : element.querySelectorAll("img[data-asset]");
    // A picture that lies over another one, such as a round one over a wide one: one part, with the element's outline.
    const image = inside.length === 1 && (inside[0] as HTMLElement).dataset.asset !== undefined ? inside[0] as HTMLImageElement : null;
    const picture = image && shownPicture(image);
    const shown = picture && placed(picture.box, view);
    const around = covers ? boxOf(element) : null;
    const place = around ? placed(around, view) : shown;
    if (place === null || styleOf(element).visibility === "hidden") continue;
    if (covers && image) framed.add(image);
    const tag = TAGS.find((name) => name === image?.closest<HTMLElement>("[data-tag]")?.dataset.tag);
    parts.push({
      ...place, covers, corners: around ? cornersOf(styleOf(element), around) : picture!.corners,
      asset: image && picture && shown ? { type: (image.dataset.asset ?? "").slice(0, 64), width: shown.width, height: shown.height, cut: picture.cut } : null,
      ...(tag ? { tag } : {}),
    });
  }
  return parts;
}

/** Measures now and at each new width. The function it gives back stops, and takes the marks off the canvas. */
export function followMarks(frame: HTMLIFrameElement, page: Document, send: (message: PageInputMessage) => void): () => void {
  // Only the page that was loaded first is ever read.
  const measure = () => { if (frame.contentDocument === page) send({ type: "marks", parts: measureMarks(page) }); };
  const observer = new ResizeObserver(measure);
  // It calls once at the start too.
  observer.observe(frame);
  return () => {
    observer.disconnect();
    send({ type: "marks", parts: [] });
  };
}
