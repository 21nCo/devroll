/** How wide a label's text is on the screen and how many lines it takes, so that the layout keeps room for it before it is drawn. */

/** The size of a label where the page has no theme. */
const LABEL_SIZE = "0.75rem";
const widths = new Map<string, number>();
let pen: CanvasRenderingContext2D | null | undefined;
/** Goes up when a font of the page has loaded. What was measured before no longer holds, and the layout is made again. */
let loads = $state(0);

if (typeof document !== "undefined") document.fonts?.addEventListener("loadingdone", () => {
  widths.clear();
  loads += 1;
});

function penOfLabels(): CanvasRenderingContext2D | null {
  if (pen === undefined) pen = document.createElement("canvas").getContext("2d");
  if (pen && widths.size === 0) {
    const style = getComputedStyle(document.body);
    const size = style.getPropertyValue("--uifn-typography-size-xs").trim() || LABEL_SIZE;
    const rem = size.endsWith("rem") ? parseFloat(getComputedStyle(document.documentElement).fontSize) : 1;
    pen.font = `${parseFloat(size) * rem}px ${style.fontFamily}`;
  }
  return pen;
}

function textWidth(text: string): number {
  void loads;
  let width = widths.get(text);
  if (width === undefined) {
    width = penOfLabels()?.measureText(text).width ?? text.length * 6.5;
    widths.set(text, width);
  }
  return width;
}

const wordsOf = (text: string): string[] => text.split(/\s+/).filter(Boolean);

export const longestWord = (text: string): number => Math.max(0, ...wordsOf(text).map(textWidth));

/** The lines of a text in this width. A word that is wider has a line of its own and is not broken. */
export function linesOf(text: string, width: number): number {
  let lines = 0;
  let line = "";
  for (const word of wordsOf(text)) {
    const longer = line === "" ? word : `${line} ${word}`;
    if (line === "" || textWidth(longer) > width) {
      lines += 1;
      line = word;
    } else line = longer;
  }
  return lines;
}
