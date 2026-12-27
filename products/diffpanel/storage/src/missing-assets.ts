import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { AssetStore } from "./assets/asset-store.js";
import { collectBlockRefs, type ScreenshotRefLocation } from "./screenshot-refs.js";

export { screenshotRefsInGeneratedReview, type ScreenshotRefLocation } from "./screenshot-refs.js";

/** Raised when publishing a review whose screenshot refs are not all stored in the local image library. */
export class MissingAssetError extends Error {
  readonly code = "asset_missing" as const;

  constructor(readonly paths: readonly string[]) {
    super(`Missing library assets: ${paths.join(", ")}`);
    this.name = "MissingAssetError";
  }
}

/** Every screenshot image ref in a diffpanel.review/1 request, with its JSON path. */
export function screenshotRefsInRequest(request: ReviewRequest): ScreenshotRefLocation[] {
  return collectBlockRefs(
    request.items.flatMap((item, itemIndex) => (!isDecisionItem(item) ? [] :
      (item.evidence ?? []).flatMap((entry, entryIndex) => (entry.type !== "screenshots" ? [] :
        [{ block: entry, prefix: `$.items[${itemIndex}].evidence[${entryIndex}]` }])))),
  );
}

/**
 * Returns the JSON paths of every ref not stored in `<home>`'s image library, in schema order.
 * Leaves the filesystem untouched when there are no refs or `assets.sqlite` has not been created yet.
 */
export async function findMissingAssetPaths(home: string, refs: readonly ScreenshotRefLocation[]): Promise<string[]> {
  if (refs.length === 0) return [];
  const databaseExists = await access(join(home, "assets.sqlite")).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (!databaseExists) return refs.map(({ path }) => path);

  const store = await AssetStore.open(home);
  try {
    const present = new Map<string, boolean>();
    for (const { ref } of refs) {
      if (present.has(ref)) continue;
      const asset = store.get(ref);
      if (!asset) {
        present.set(ref, false);
        continue;
      }
      const info = await stat(store.pathOf(ref)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      present.set(ref, info !== null && info.isFile() && info.size === asset.bytes);
    }
    return refs.filter(({ ref }) => !present.get(ref)).map(({ path }) => path);
  } finally {
    store.close();
  }
}
