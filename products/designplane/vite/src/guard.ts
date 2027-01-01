import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join } from "node:path";
import { DATA_DIRECTORY } from "@designplane/core";
import { isInside, realPathOfNearest } from "@designplane/core/node";

/** A pattern for Vite's `server.fs.deny`, so Vite refuses to read the data directory by its resolved path too. */
export const DATA_DENY_PATTERN = `**/${DATA_DIRECTORY}/**`;
/** Vite's own `server.fs.deny` (7.3.x), which a config that sets the option replaces rather than extends. */
export const VITE_DEFAULT_FS_DENY = [".env", ".env.*", "*.{crt,pem}", "**/.git/**"];
const FS_PREFIX = "/@fs/";

/** The request's path with percent-encoding undone, and whether all of it could be decoded. */
function decodedPath(url: string): { readonly path: string; readonly decoded: boolean } {
  let path = url.split(/[?#]/, 1)[0] ?? "";
  // More than once: a middleware further on may decode again.
  for (let round = 0; round < 4; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(path);
    } catch {
      return { path, decoded: false };
    }
    if (next === path) break;
    path = next;
  }
  return { path, decoded: true };
}

/**
 * Whether a request names the data directory in its URL: any path segment that a file system reads as `.designplane`
 * (any case, trailing dots or spaces ignored), under `/` or `\`, encoded or not. A path that does not decode is
 * refused when it mentions the directory at all.
 */
export function isDataRequest(url: string): boolean {
  const { path, decoded } = decodedPath(url);
  const lower = path.toLowerCase();
  if (!decoded && lower.includes(DATA_DIRECTORY.slice(1))) return true;
  return lower.split(/[/\\]/).some((segment) => segment.split(":", 1)[0]!.replace(/[. ]+$/, "") === DATA_DIRECTORY);
}

export interface DataGuardOptions {
  /** Vite's root. */
  readonly root: string;
  /** Vite's `base`. */
  readonly base: string;
  /** Vite's public directory, or an empty string. */
  readonly publicDir: string;
  /** `<projectRoot>/.designplane`. */
  readonly dataDirectory: string;
}

/** Whether `file`, once links are followed, is the data directory or lies in it. */
export async function isDataFile(file: string, dataDirectory: string): Promise<boolean> {
  if (file.includes("\0") || !isAbsolute(file)) return false;
  try {
    return isInside(await realPathOfNearest(dataDirectory), await realPathOfNearest(file));
  } catch {
    return false;
  }
}

/** The files Vite could read for a request path: below its root, below the public directory, or by absolute path. */
function candidateFiles(path: string, options: DataGuardOptions): string[] {
  const below = options.base !== "/" && path.startsWith(options.base) ? `/${path.slice(options.base.length)}` : path;
  if (below.startsWith(FS_PREFIX)) return [below.slice(FS_PREFIX.length - 1), below.slice(FS_PREFIX.length)];
  return [options.root, options.publicDir].filter(Boolean).map((directory) => join(directory, below));
}

/**
 * Connect middleware that answers `404` for anything in the project's `.designplane` directory, which holds the
 * daemon's token: by the directory's name in the URL, or by the file the request would open (a link to the directory
 * under another name). It runs before Vite's own file serving, and also when `server.fs.strict` is off.
 */
export function dataGuard(options: DataGuardOptions) {
  const refuse = (response: ServerResponse): void => {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end("Not found");
  };
  return (request: IncomingMessage, response: ServerResponse, next: () => void): void => {
    const url = request.url ?? "";
    if (isDataRequest(url)) return refuse(response);
    const files = candidateFiles(decodedPath(url).path, options);
    void Promise.all(files.map((file) => isDataFile(file, options.dataDirectory)))
      .then((hits) => (hits.includes(true) ? refuse(response) : next()), () => refuse(response));
  };
}
