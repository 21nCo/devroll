export interface ItemDestination {
  itemId: string;
  anchor?: string;
}

export type Route = { kind: "home" } | { kind: "schema" } | { kind: "archive" } | { kind: "review"; reviewId: string; item?: ItemDestination } | { kind: "unknown" };

/** The report schema docs page. */
export const SCHEMA_PATH = "/schema";
/** The Archive page. */
export const ARCHIVE_PATH = "/archive";
const MAX_ITEM_PATH_BYTES = 8 * 1024;
const ROUTE_PATTERN = /^\/r\/([^/]+)(?:\/r\/([^/]+)(?:\/a\/([^/]+))?)?$/;

/**
 * URL parsers normalise dot segments, including percent-encoded ones. Escape dot IDs and IDs that begin with the
 * escape marker, as the daemon does for review IDs.
 */
function encodeSegment(id: string): string {
  const marked = id === "." || id === ".." || id.startsWith("~") ? `~${id}` : id;
  try {
    return encodeURIComponent(marked);
  } catch {
    // Stored item and anchor IDs can contain unpaired surrogates. JSON escapes those losslessly.
    return `~!${encodeURIComponent(JSON.stringify(id))}`;
  }
}

function decodeSegment(segment: string): string {
  const id = decodeURIComponent(segment);
  if (id.startsWith("~!")) {
    const decoded: unknown = JSON.parse(id.slice(2));
    if (typeof decoded !== "string") throw new Error("Invalid escaped ID");
    return decoded;
  }
  return id.startsWith("~") ? id.slice(1) : id;
}

export function reviewPath(reviewId: string, item?: ItemDestination): string {
  const base = `/r/${encodeSegment(reviewId)}`;
  if (!item) return base;
  const itemPath = `/r/${encodeSegment(item.itemId)}`;
  const subpath = item.anchor === undefined ? itemPath : `${itemPath}/a/${encodeSegment(item.anchor)}`;
  // Long stored IDs still work on reload. A fragment stays on the client and leaves room for HTTP headers.
  return base.length + subpath.length > MAX_ITEM_PATH_BYTES ? `${base}#${subpath}` : `${base}${subpath}`;
}

export function parseRoute(pathname: string, hash = ""): Route {
  if (pathname === "/") return { kind: "home" };
  if (pathname === SCHEMA_PATH) return { kind: "schema" };
  if (pathname === ARCHIVE_PATH) return { kind: "archive" };
  const match = ROUTE_PATTERN.exec(pathname);
  if (!match) return { kind: "unknown" };
  const [, review, item, anchor] = match;
  if (item === undefined && hash.startsWith("#/r/")) return parseRoute(pathname + hash.slice(1));
  try {
    const reviewId = decodeSegment(review!);
    if (item === undefined) return { kind: "review", reviewId };
    return { kind: "review", reviewId, item: { itemId: decodeSegment(item), ...(anchor === undefined ? {} : { anchor: decodeSegment(anchor) }) } };
  } catch {
    return { kind: "unknown" };
  }
}
