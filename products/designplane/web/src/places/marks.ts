/** The crop marks: what the places do with an asset, on the board, and what is measured on the page of a place. */
import type { PagePart, PluginFile, PluginMark } from "@designplane/core";

/** The marks of an asset type itself, then those of each place that names it. */
export const boardMarks = (plugin: PluginFile, type: string): PluginMark[] => [
  ...plugin.assets.find(({ id }) => id === type)?.marks ?? [],
  ...plugin.places.flatMap(({ marks }) => (marks && Object.hasOwn(marks, type) ? marks[type]! : [])),
];

export interface Tag { text: string; x: number; y: number; width: number }
interface Size { width: number; height: number }
interface Box extends Size { x: number; y: number }

/** A size tag as it is drawn, in pixels of the page. */
export const TAG_HEIGHT = 17;
const TAG_PADDING = 10;
const TAG_GAP = 3;
const NARROWEST = 60;

/** An outline stands this far outside of its part. */
export const OUTSIDE = 3;
export const outsideRadius = (corner: number): number => (corner > 0 ? corner + OUTSIDE : 0);

/**
 * The outline of a picture goes behind the pictures that lie over it: its own box as a path, with a hole for each of
 * them. Null when there is none.
 */
export function behind(part: PagePart, parts: readonly PagePart[]): string | null {
  const over = part.covers ? [] : parts.filter((other) => other.covers && other.asset && meet(part, other));
  if (over.length === 0) return null;
  const holes = over.map(({ x, y, width, height, corners }) => {
    const [a, b, c, d] = corners.map(outsideRadius) as [number, number, number, number];
    const [left, top, right, bottom] = [x - part.x, y - part.y, x - part.x + width + OUTSIDE * 2, y - part.y + height + OUTSIDE * 2];
    return `M${left + a} ${top}H${right - b}A${b} ${b} 0 0 1 ${right} ${top + b}V${bottom - c}A${c} ${c} 0 0 1 ${right - c} ${bottom}H${left + d}A${d} ${d} 0 0 1 ${left} ${bottom - d}V${top + a}A${a} ${a} 0 0 1 ${left + a} ${top}Z`;
  });
  return `path(evenodd, "M0 0H${part.width + OUTSIDE * 2}V${part.height + OUTSIDE * 2}H0Z${holes.join("")}")`;
}

/** What is cut off at two opposite sides, in pixels of the file. One pixel may come from rounding. */
function cutOff(before: number, after: number, names: readonly [string, string]): string[] {
  const [one, other] = [Math.round(before), Math.round(after)];
  if (one > 1 && Math.abs(one - other) <= 1) return [`${one} px of the file cut ${names.join(" and ")}`];
  return [one, other].flatMap((cut, index) => (cut > 1 ? [`${cut} px of the file cut ${names[index]}`] : []));
}

/** The size a picture is shown at, and what is cut off its file. `file` is the size of its type. */
export function sizeText({ width, height, cut: [top, right, bottom, left] }: NonNullable<PagePart["asset"]>, file: Size | undefined): string[] {
  const size = `${Math.round(width)} × ${Math.round(height)}`;
  const cuts = file ? [...cutOff(left * file.width, right * file.width, ["left", "right"]), ...cutOff(top * file.height, bottom * file.height, ["top", "bottom"])] : [];
  return cuts.length > 0 ? [[size, ...cuts].join(", "), size] : [size];
}

const meet = (one: Box, other: Box): boolean =>
  one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height;

/**
 * Where the size tags stand: outside their asset, and over no asset, marked part or other tag. One that would lie over
 * something moves along its row, away from its corner. It gives up its longer text, and then itself, when there is no room in the window.
 */
export function placeTags(parts: readonly PagePart[], room: Size, fileSize: (type: string) => Size | undefined, textWidth: (text: string) => number): Tag[] {
  const taken: Box[] = [...parts];
  const tags: Tag[] = [];
  for (const { asset, tag = "below", ...part } of parts) {
    if (!asset || tag === "none" || asset.width < NARROWEST) continue;
    const y = tag === "above" ? part.y - TAG_GAP - TAG_HEIGHT : tag === "beside" ? part.y + part.height - TAG_HEIGHT : part.y + part.height + TAG_GAP;
    for (const text of sizeText(asset, fileSize(asset.type))) {
      const width = Math.ceil(textWidth(text)) + TAG_PADDING;
      const box: Box = { x: tag === "end" ? part.x + part.width - width : tag === "beside" ? part.x + part.width + TAG_GAP : part.x, y, width, height: TAG_HEIGHT };
      for (let other = taken.find((each) => meet(box, each)); other !== undefined; other = taken.find((each) => meet(box, each))) {
        box.x = tag === "end" ? other.x - TAG_GAP - width : other.x + other.width + TAG_GAP;
      }
      if (box.x < 0 || box.y < 0 || box.x + width > room.width || box.y + TAG_HEIGHT > room.height) continue;
      taken.push(box);
      tags.push({ text, x: box.x, y: box.y, width });
      break;
    }
  }
  return tags;
}
