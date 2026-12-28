import { flushSync, mount } from "svelte";
import { pairKey } from "../../evidence/screenshots/compare/pair";
import type { ScreenshotLibrary } from "../../evidence/screenshots/library";
import Screenshots from "../../evidence/screenshots/Screenshots.svelte";
import { DATA_ID, type InlineScreenshots } from "./model";

// Runs in an exported page: puts the app's own screenshot viewer in each block's place, on the images the file carries.
// Built into one script by bundle.ts.
const { images, diffs } = JSON.parse(document.getElementById(DATA_ID)!.textContent!) as InlineScreenshots;

/** An address that never loads, so the viewer shows the image as missing. */
const MISSING = "data:,";

const library: ScreenshotLibrary = {
  image: (ref) => images[ref] ?? MISSING,
  mask: (before, after) => diffs[pairKey(before, after)]?.mask ?? MISSING,
  diff: async (before, after) => diffs[pairKey(before, after)]?.diff ?? null,
  retry: "export the review again",
};

for (const target of document.querySelectorAll<HTMLElement>("[data-screenshots]")) {
  const block = JSON.parse(target.dataset.screenshots!);
  target.replaceChildren();
  mount(Screenshots, { target, props: { block, library } });
}
flushSync();
