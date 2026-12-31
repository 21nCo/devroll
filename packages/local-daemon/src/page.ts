import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { OutgoingHttpHeaders } from "node:http";
import { extname, join, sep } from "node:path";
import type { LocalDaemonInfo, LocalRouteContext } from "./daemon.js";
import { notFound, sendEmpty, sendPage } from "./http.js";
import type { RouteParams } from "./routes.js";

type DaemonAddress = Pick<LocalDaemonInfo, "host" | "port">;

/** The origin of pages the daemon serves itself. */
export function daemonOrigin(info: DaemonAddress): string {
  return `http://${info.host}:${info.port}`;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
});

/** The access check reads these headers, so a kept answer is only for a request that sends the same ones. */
const VARY = "Origin, Authorization, Sec-Fetch-Site";
const IMMUTABLE = "private, max-age=31536000, immutable";
const REVALIDATE = "private, no-cache";

// One descriptor is checked and read, so a link put in the file's place meanwhile is not followed. Non-blocking,
// because opening a pipe would otherwise wait for a writer that never comes.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MISSING = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG"]);

export interface StaticDirectoryOptions {
  /** The folder of built web files. Nothing outside it is ever read, through a link or otherwise. */
  readonly directory: string;
  /**
   * The file, relative to `directory`, that answers the empty path and any path without a file extension (a
   * client-side route), such as `index.html`. `null` answers those with 404.
   */
  readonly indexFallback: string | null;
  /** The content security policy of every response; a function is asked on each request. */
  readonly csp: string | (() => string);
  /** Paths under this prefix (such as `assets/`) have content-hashed names and may be kept by the browser forever. */
  readonly immutablePrefix?: string;
}

/** Splits a request path into safe segments, or `null` for one that could name something outside the folder. */
function safeSegments(path: string): string[] | null {
  const segments = path.split("/").filter((segment, index, all) => segment !== "" || (index !== 0 && index !== all.length - 1));
  const unsafe = (segment: string) => segment === "" || segment.startsWith(".") || /[\\\0:]/.test(segment);
  return segments.some(unsafe) ? null : segments;
}

async function readInside(root: string, segments: readonly string[]): Promise<Buffer | null> {
  try {
    const file = await realpath(join(root, ...segments));
    // Both paths are real, so a link that leads out of the folder shows here.
    if (!file.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) return null;
    const handle = await open(file, READ_FLAGS);
    try {
      return (await handle.stat()).isFile() ? await handle.readFile() : null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (MISSING.has((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/**
 * A route handler that serves a daemon's own web app from a folder. Mount it on a `*path` route (the parameter
 * is the path inside the folder) or on a fixed route (the URL path is used). GET only.
 */
export function serveStaticDirectory(
  options: StaticDirectoryOptions,
): (context: LocalRouteContext<LocalDaemonInfo>, params?: RouteParams) => Promise<void> {
  const { indexFallback, immutablePrefix } = options;
  let root: Promise<string> | undefined;

  return async ({ request, response, url, headers }, params) => {
    let requested = params?.path;
    if (requested === undefined) {
      try {
        requested = decodeURIComponent(url.pathname);
      } catch {
        throw notFound();
      }
    }
    const segments = safeSegments(requested);
    if (!segments) throw notFound();
    root ??= realpath(options.directory);
    const directory = await root.catch((error: unknown) => {
      root = undefined;
      if (MISSING.has((error as NodeJS.ErrnoException).code ?? "")) throw notFound();
      throw error;
    });

    let path = segments.join("/");
    let mediaType = MEDIA_TYPES[extname(path).toLowerCase()];
    let data = segments.length > 0 && mediaType !== undefined ? await readInside(directory, segments) : null;
    if (!data) {
      // A missing file with an extension is a missing asset, never the document.
      const fallback = indexFallback === null || extname(path) !== "" ? null : safeSegments(indexFallback);
      if (!fallback || fallback.length === 0) throw notFound();
      path = fallback.join("/");
      mediaType = MEDIA_TYPES[extname(path).toLowerCase()] ?? "text/html; charset=utf-8";
      data = await readInside(directory, fallback);
      if (!data) throw notFound();
    }

    // The policy is part of what the validator stands for: a browser keeps the headers of the response it has
    // stored when it is told 304, so a page whose policy changed must be sent again.
    const csp = typeof options.csp === "function" ? options.csp() : options.csp;
    const etag = `"${createHash("sha256").update(data).update("\0").update(csp).digest("base64url").slice(0, 32)}"`;
    const cache: OutgoingHttpHeaders = {
      ...headers,
      etag,
      vary: VARY,
      "cache-control": immutablePrefix !== undefined && immutablePrefix !== "" && path.startsWith(immutablePrefix) ? IMMUTABLE : REVALIDATE,
    };
    const known = (request.headers["if-none-match"] ?? "").split(",").map((value) => value.trim().replace(/^W\//, ""));
    if (known.includes(etag) || known.includes("*")) {
      sendEmpty(response, 304, cache);
      return;
    }
    sendPage(response, {
      body: data,
      mediaType: mediaType ?? "application/octet-stream",
      csp,
      headers: cache,
    });
  };
}
