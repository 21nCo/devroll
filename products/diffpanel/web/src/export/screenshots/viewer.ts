import { flushSync, mount } from "svelte";
import Screenshots from "../../evidence/screenshots/Screenshots.svelte";
import { DATA_ID, exportLibrary, type ScreenshotData } from "./model";

// Runs in an exported page: puts the app's own screenshot viewer in each block's place, on the images the file carries.
// Built into one script by bundle.ts.
const data = JSON.parse(document.getElementById(DATA_ID)!.textContent!) as ScreenshotData;

// The page carries each image once, where it shows without scripts. All are read before the first viewer takes a place.
const images: Record<string, string> = {};
for (const image of document.querySelectorAll<SVGImageElement>("image[data-image]")) {
  images[image.dataset.image!] = image.getAttribute("href")!;
}
const library = exportLibrary({ ...data, images });

for (const target of document.querySelectorAll<HTMLElement>("[data-screenshots]")) {
  const block = JSON.parse(target.dataset.screenshots!);
  target.replaceChildren();
  mount(Screenshots, { target, props: { block, library, capped: true } });
}
flushSync();
