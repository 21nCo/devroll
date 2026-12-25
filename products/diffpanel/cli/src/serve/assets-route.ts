import { dirname, join, relative } from "node:path";
import {
  DaemonHttpError, invalidRequest, notFound, sendBytes, sendJson, type LocalDaemonInfo, type LocalRouteContext,
} from "@devroll/local-daemon";
import { AssetError, AssetStore } from "@diffpanel/storage";
import type { HttpMethod } from "@superfunctions/http";
import { asset, staysInLibrary } from "./web.js";

export type AssetRoute = "library-image" | "library-diff-mask" | "library-diff";

export const assetRoutes: ReadonlyArray<{ name: AssetRoute; method: HttpMethod; path: string }> = [
  { name: "library-diff-mask", method: "GET", path: "/api/assets/diff" },
  { name: "library-diff", method: "GET", path: "/api/assets/diff.json" },
  { name: "library-image", method: "GET", path: "/api/assets/:ref" },
];

export function isAssetRoute(route: string): route is AssetRoute {
  return assetRoutes.some(({ name }) => name === route);
}

// A ref is the hash of its bytes and a stored diff is never computed again, so an answer is kept. The access check
// reads these headers, so a kept answer is only for a request that sends the same ones.
const CACHE_HEADERS = {
  "cache-control": "private, max-age=31536000, immutable",
  vary: "Origin, Authorization, Sec-Fetch-Site",
};

/** Serves the images in the local library, and the stored diff of a before/after pair. The store checks every ref. */
export async function handleAssetRoute(
  route: AssetRoute, { response, url, params, headers }: LocalRouteContext<LocalDaemonInfo>, home: string,
): Promise<void> {
  const cached = { ...headers, ...CACHE_HEADERS };
  const store = await AssetStore.open(home).catch((error: unknown) => {
    // A library that links out of its folder serves nothing.
    if (error instanceof AssetError && error.code === "outside-library") throw notFound();
    throw error;
  });
  // The store names the file; it is read only when it really is inside the library's assets folder.
  const read = async (path: string) => {
    const bytes = await asset(store.home, "assets", relative(store.assetsPath, path));
    if (!bytes) throw notFound();
    return bytes;
  };
  try {
    if (route === "library-image") {
      const record = store.get(decodeRef(params.ref!));
      if (!record) throw notFound();
      return sendBytes(response, record.type, await read(store.pathOf(record.ref)), cached);
    }
    const [before, after] = ["before", "after"].map((side) => store.get(url.searchParams.get(side) ?? ""));
    // A diff row can outlive an image that `assets gc` removed while the diff was computed.
    if (!before || !after) throw notFound();
    // A new pair's mask is written in `tmp` and renamed into its folder. Both folders, and the mask's own path, have to be
    // inside the library before the store does that. The folder is checked by itself: a mask that links back inside
    // would otherwise hide a folder that leads out.
    const maskPath = store.maskPathOf(before.ref, after.ref);
    for (const path of [join(store.assetsPath, "tmp"), dirname(maskPath), maskPath]) {
      if (!await staysInLibrary(store.home, relative(store.assetsPath, path))) throw notFound();
    }
    const diff = await store.getDiff(before.ref, after.ref, read);
    const mask = await read(diff.maskPath);
    if (route === "library-diff-mask") return sendBytes(response, "image/png", mask, cached);
    const { beforeRef, afterRef, width, height, changedPixels, totalPixels, score } = diff;
    return sendJson(response, 200, {
      beforeRef,
      afterRef,
      beforeSize: { width: before.width, height: before.height },
      afterSize: { width: after.width, height: after.height },
      width,
      height,
      changedPixels,
      totalPixels,
      score,
      areas: store.changedAreas(mask),
    }, cached);
  } catch (error) {
    // A record whose file is gone cannot be compared.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound();
    if (!(error instanceof AssetError)) throw error;
    if (error.code === "not-found" || error.code === "outside-library") throw notFound();
    if (error.code === "invalid-ref") throw invalidRequest(error.message);
    // The images are stored but have no diff: too large together, or damaged pixel data.
    throw new DaemonHttpError(422, error.code.replaceAll("-", "_"), error.message);
  } finally {
    store.close();
  }
}

function decodeRef(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalidRequest("Invalid image ref encoding");
  }
}
