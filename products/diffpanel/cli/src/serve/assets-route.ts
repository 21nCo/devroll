import {
  DaemonHttpError, invalidRequest, notFound, sendBytes, sendJson, type LocalDaemonInfo, type LocalRouteContext,
} from "@devroll/local-daemon";
import { AssetError } from "@diffpanel/storage";
import type { HttpMethod } from "@superfunctions/http";
import { isNotStored, LibraryImages } from "../assets/library-images.js";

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
  let library: LibraryImages | undefined;
  try {
    library = await LibraryImages.open(home);
    if (route === "library-image") {
      const { record, bytes } = await library.image(decodeRef(params.ref!));
      return sendBytes(response, record.type, bytes, cached);
    }
    const before = url.searchParams.get("before") ?? "";
    const after = url.searchParams.get("after") ?? "";
    if (route === "library-diff-mask") return sendBytes(response, "image/png", await library.compareMask(before, after), cached);
    return sendJson(response, 200, library.summary(await library.compare(before, after)), cached);
  } catch (error) {
    if (isNotStored(error)) throw notFound();
    if (!(error instanceof AssetError)) throw error;
    if (error.code === "invalid-ref") throw invalidRequest(error.message);
    // The images are stored but have no diff: too large together, or damaged pixel data.
    throw new DaemonHttpError(422, error.code.replaceAll("-", "_"), error.message);
  } finally {
    library?.close();
  }
}

function decodeRef(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalidRequest("Invalid image ref encoding");
  }
}
