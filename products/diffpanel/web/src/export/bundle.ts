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

const bytesOf = (uri: string): Uint8Array => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");

/** Decides the form, and gives each image its place in it. */
export function placeScreenshots(inlined: InlineScreenshots = { images: {}, diffs: {} }, budget = IMAGE_BUDGET): PlacedScreenshots {
  const images = Object.entries(inlined.images).map(([ref, uri]) => ({ ref, bytes: bytesOf(uri) }));
  const masks = Object.entries(inlined.diffs).map(([key, { diff, mask }]) => ({ key, diff, bytes: bytesOf(mask) }));
  const imageBytes = [...images, ...masks].reduce((sum, { bytes }) => sum + bytes.length, 0);
  const screenshots = images.length;
  if (imageBytes <= budget) return { form: "file", screenshots, imageBytes, addresses: inlined, assets: {} };

  const addresses: InlineScreenshots = { images: {}, diffs: {} };
  const assets: Record<string, Uint8Array> = {};
  // Counted names: a ref holds a colon and a pair's key is long, and not every system takes those in a file name.
  images.forEach(({ ref, bytes }, index) => {
    const path = `assets/image-${index + 1}.webp`;
    addresses.images[ref] = path;
    assets[path] = bytes;
  });
  masks.forEach(({ key, diff, bytes }, index) => {
    const path = `assets/changes-${index + 1}.png`;
    addresses.diffs[key] = { diff, mask: path };
    assets[path] = bytes;
  });
  return { form: "bundle", screenshots, imageBytes, addresses, assets };
}

/** The ZIP file. The images are compressed already, so they are stored as they are. */
export function zipBundle(html: string, assets: Record<string, Uint8Array>, exportedAt: string): Uint8Array {
  const mtime = new Date(exportedAt);
  const files: Zippable = {};
  for (const [path, bytes] of Object.entries(assets)) files[path] = [bytes, { level: 0, mtime }];
  files["review.html"] = [strToU8(html), { mtime }];
  return zipSync(files);
}
