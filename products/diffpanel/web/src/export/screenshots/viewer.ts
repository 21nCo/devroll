import { flushSync, mount } from "svelte";
import type { ImageFile, ScreenshotLibrary } from "../../evidence/screenshots/library";
import Screenshots from "../../evidence/screenshots/Screenshots.svelte";
import { carriedSize, DATA_ID, pairKey, type InlineScreenshots } from "./model";

// Runs in an exported page: puts the app's own screenshot viewer in each block's place, on the images the file carries.
// Built into one script by bundle.ts.
const { images, diffs, bytes } = JSON.parse(document.getElementById(DATA_ID)!.textContent!) as InlineScreenshots;

/** An address that never loads, so the viewer shows the image as missing. */
const MISSING = "data:,";

/** What the file itself says of an image it carries. Nothing is loaded for it. */
function fileOf(ref: string): ImageFile | null {
  const uri = images[ref];
  if (!uri) return null;
  // Beside the page, as `assets/image-1.webp`, or inside it.
  if (!uri.startsWith("data:")) return { type: `image/${uri.slice(uri.lastIndexOf(".") + 1)}`, bytes: bytes?.[ref] };
  const data = uri.slice(uri.indexOf(",") + 1).replace(/=+$/, "");
  return { type: uri.slice("data:".length, uri.indexOf(";")), bytes: Math.floor((data.length * 3) / 4) };
}

const library: ScreenshotLibrary = {
  image: (ref) => images[ref] ?? MISSING,
  mask: (before, after) => diffs[pairKey(before, after)]?.mask ?? MISSING,
  diff: async (before, after) => diffs[pairKey(before, after)]?.diff ?? null,
  file: async (ref) => fileOf(ref),
  carried: carriedSize,
  retry: "export the review again",
};

for (const target of document.querySelectorAll<HTMLElement>("[data-screenshots]")) {
  const block = JSON.parse(target.dataset.screenshots!);
  target.replaceChildren();
  mount(Screenshots, { target, props: { block, library, capped: true } });
}
flushSync();
