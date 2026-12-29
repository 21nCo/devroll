import { strToU8, zipSync, type Zippable } from "fflate";
import { IMAGE_BUDGET, type ExportForm } from "./model";
import type { InlineScreenshots } from "./screenshots/model";

// The two forms of an export. Its images stay inside the page up to the budget; past it they are files beside the page,
// and both travel in one ZIP file: review.html and assets/.

export interface PlacedScreenshots extends ExportForm {
  /** What the page reads its images from: data URIs, or paths in `assets/`. */
  addresses: InlineScreenshots;
  /** The image files of a bundle, by their path in it. */
  assets: Record<string, Uint8Array>;
}

const EMPTY_SCREENSHOTS: InlineScreenshots = { images: {}, diffs: {} };
const base64 = (uri: string) => uri.slice(uri.indexOf(",") + 1);
const bytesOf = (uri: string): Uint8Array => Buffer.from(base64(uri), "base64");

/** Reads the size of the renderer's encoded data URIs without allocating the image bytes. */
export function screenshotForm(inlined = EMPTY_SCREENSHOTS, budget = IMAGE_BUDGET): ExportForm {
  const images = Object.values(inlined.images);
  const masks = Object.values(inlined.diffs).map(({ mask }) => mask);
  const imageBytes = [...images, ...masks].reduce((sum, uri) => sum + Buffer.byteLength(base64(uri), "base64"), 0);
  return { form: imageBytes > budget ? "bundle" : "file", screenshots: images.length, imageBytes };
}

/** Decides the form, and gives each image its place in it. */
export function placeScreenshots(inlined = EMPTY_SCREENSHOTS, budget = IMAGE_BUDGET): PlacedScreenshots {
  const form = screenshotForm(inlined, budget);
  if (form.form === "file") return { ...form, addresses: inlined, assets: {} };

  const sizes: Record<string, number> = {};
  const addresses: InlineScreenshots = { ...inlined, images: {}, diffs: {}, bytes: sizes };
  const assets: Record<string, Uint8Array> = {};
  // Counted names: a ref holds a colon and a pair's key is long, and not every system takes those in a file name.
  Object.entries(inlined.images).forEach(([ref, uri], index) => {
    const path = `assets/image-${index + 1}.webp`;
    addresses.images[ref] = path;
    assets[path] = bytesOf(uri);
    sizes[ref] = assets[path].length;
  });
  Object.entries(inlined.diffs).forEach(([key, { diff, mask }], index) => {
    const path = `assets/changes-${index + 1}.png`;
    addresses.diffs[key] = { diff, mask: path };
    assets[path] = bytesOf(mask);
  });
  return { ...form, addresses, assets };
}

/** The ZIP file. The images are compressed already, so they are stored as they are. */
export function zipBundle(html: string, assets: Record<string, Uint8Array>, exportedAt: string): Uint8Array {
  const mtime = new Date(exportedAt);
  const files: Zippable = {};
  for (const [path, bytes] of Object.entries(assets)) files[path] = [bytes, { level: 0, mtime }];
  files["review.html"] = [strToU8(html), { mtime }];
  return zipSync(files);
}
