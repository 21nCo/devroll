export type Route = { kind: "home" } | { kind: "schema" } | { kind: "review"; reviewId: string } | { kind: "unknown" };

/** The report schema docs page. */
export const SCHEMA_PATH = "/schema";

/**
 * The page path for a review. URL parsers normalise dot segments, including percent-encoded ones, so the daemon marks
 * the two dot IDs, and IDs that begin with the marker, with a leading "~".
 */
export function reviewPath(reviewId: string): string {
  const marked = reviewId === "." || reviewId === ".." || reviewId.startsWith("~") ? `~${reviewId}` : reviewId;
  return `/r/${encodeURIComponent(marked)}`;
}

export function parseRoute(pathname: string): Route {
  if (pathname === "/") return { kind: "home" };
  if (pathname === SCHEMA_PATH) return { kind: "schema" };
  const match = /^\/r\/([^/]+)$/.exec(pathname);
  if (!match) return { kind: "unknown" };
  let segment: string;
  try {
    segment = decodeURIComponent(match[1]!);
  } catch {
    return { kind: "unknown" };
  }
  return { kind: "review", reviewId: segment.startsWith("~") ? segment.slice(1) : segment };
}
