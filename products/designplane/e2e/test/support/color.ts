import type { Page } from "@playwright/test";

/** The colour of one pixel of a PNG picture, read by the browser of the page. */
export const color = (page: Page, png: Buffer | null, x: number, y: number) => page.evaluate(async ({ data, x, y }) => {
  const image = new Image();
  image.src = `data:image/png;base64,${data}`;
  await image.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return [...context.getImageData(x, y, 1, 1).data].slice(0, 3);
}, { data: png!.toString("base64"), x, y });
