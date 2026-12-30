import { constants, type BigIntStats } from "node:fs";
import { open, readlink, stat, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, sep } from "node:path";
import { DaemonHttpError, invalidRequest, notFound, sendJson, type LocalDaemonInfo, type LocalRouteContext } from "@devroll/local-daemon";
import { canonicalPath, resolvesInside } from "@diffpanel/storage";

const placeholder = Buffer.from(
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Diffpanel</title>' +
  '<main><h1>Diffpanel</h1><p>The review interface will appear here when the web package is available.</p></main></html>',
);
const types = new Map([
  [".js", "text/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"], [".webp", "image/webp"], [".woff2", "font/woff2"],
]);

// Both paths are canonical, so compare them exactly: path.relative() ignores case on Windows,
// which would let a case-variant sibling directory pass as a descendant.
function inside(directory: string, file: string): boolean {
  const prefix = directory.endsWith(sep) ? directory : `${directory}${sep}`;
  return file.length > prefix.length && file.startsWith(prefix);
}

// One descriptor is checked and read, so a link put in the file's place in between is not followed. Non-blocking,
// because opening a pipe would otherwise wait for a writer that never comes.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
// macOS: the open fails when any part of the path is a link. Node passes the flag on but has no name for it.
const MACOS_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000;

// Opens the file at `file`, a real path, or returns null when another file was opened. A folder on the way can become a
// link after the path was checked, so the system has to confirm the open file itself: macOS refuses every link while it
// opens, and Linux names the file a descriptor has open. Node offers neither on Windows, so there only the check of the
// path before the open protects the read, and such a folder is not noticed.
async function openChecked(file: string): Promise<FileHandle | null> {
  if (process.platform === "darwin") return open(file, MACOS_READ_FLAGS);
  const handle = await open(file, READ_FLAGS);
  if (process.platform !== "linux") return handle;
  // Compared as bytes, because decoding could turn another name into this one. Without an answer nothing is confirmed.
  const opened = await readlink(`/proc/self/fd/${handle.fd}`, { encoding: "buffer" }).catch(() => null);
  if (opened?.equals(Buffer.from(file))) return handle;
  await handle.close();
  return null;
}

// Another file can be moved to the same path after the check. On Windows the server keeps to the check of the path.
function isCheckedFile(checked: BigIntStats, opened: BigIntStats): boolean {
  return process.platform === "win32" || (checked.dev === opened.dev && checked.ino === opened.ino);
}

// Reads `path` under `root/scope` only when its real path stays inside the real `scope` directory.
// A subdirectory scope must itself resolve strictly inside the real web root, so symlinks cannot
// reach files beside it; only the page scope (".") may be the web root itself. The image library's `assets` folder is
// read the same way, with the Diffpanel home as the root.
export async function asset(root: string, scope: "." | "assets", path: string): Promise<Buffer | null> {
  try {
    const canonicalRoot = await canonicalPath(root);
    if (!canonicalRoot) return null;
    const canonicalScope = await canonicalPath(join(canonicalRoot, scope));
    if (!canonicalScope) return null;
    if (scope === "." ? canonicalScope !== canonicalRoot : !inside(canonicalRoot, canonicalScope)) return null;
    const file = await canonicalPath(join(canonicalScope, path));
    if (!file || !inside(canonicalScope, file)) return null;
    // Only a regular file is opened: a folder or a socket cannot be read, and a pipe would wait.
    const checked = await stat(file, { bigint: true });
    if (!checked.isFile()) return null;
    const handle = await openChecked(file);
    if (!handle) return null;
    try {
      const opened = await handle.stat({ bigint: true });
      return opened.isFile() && isCheckedFile(checked, opened) ? await handle.readFile() : null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === "ELOOP") return null;
    throw error;
  }
}

// Whether reading or writing `path` in the image library stays inside its `assets` folder, for a file the store
// touches itself. The folder has to be inside the home.
export async function staysInLibrary(home: string, path: string): Promise<boolean> {
  const canonicalHome = await canonicalPath(home);
  const library = canonicalHome && await canonicalPath(join(canonicalHome, "assets"));
  if (!canonicalHome || !library || !inside(canonicalHome, library)) return false;
  return resolvesInside(library, join(library, path));
}

export function sendPageRefusal(
  request: IncomingMessage, response: ServerResponse, forbiddenHost = false,
): void {
  let error: DaemonHttpError = notFound();
  if (forbiddenHost) error = new DaemonHttpError(403, "forbidden_origin", "Not an address of Diffpanel");
  else if (request.url?.startsWith("/api/")) error = new DaemonHttpError(410, "moved", "Diffpanel was updated. Reload this page.");
  // A 404 alone does not remove a service worker in Chromium.
  sendJson(response, error.status, { schemaVersion: 1, error: { code: error.code, message: error.message } }, {
    ...(request.headers["service-worker"] !== undefined && { "clear-site-data": '"storage"' }),
  });
}

export async function servePage(
  route: "page" | "asset", { request, response, headers, params }: LocalRouteContext<LocalDaemonInfo>, root: string,
) {
  let type = "text/html; charset=utf-8";
  let data: Buffer;
  if (route === "page") {
    data = await asset(root, ".", "index.html") ?? placeholder;
  } else {
    let path: string;
    try {
      path = decodeURIComponent(params.path!);
    } catch {
      throw invalidRequest("Invalid asset path encoding");
    }
    // Vite's deployed assets live under /assets. Do not resolve arbitrary files beside them.
    if (path.includes("\\") || path.split("/").some((part) => part === ".." || part === "." || part.includes("\0"))) {
      throw notFound();
    }
    const media = types.get(extname(path));
    if (!media || !path.startsWith("/assets/")) throw notFound();
    const file = await asset(root, "assets", path.slice("/assets/".length));
    if (!file) throw notFound();
    type = media;
    data = file;
  }
  response.writeHead(200, {
    ...headers,
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "content-type": type,
    "content-length": data.byteLength,
    // A tab left open asks again on a port that may be another program's by then: that must not name the review.
    "referrer-policy": "origin",
    "x-content-type-options": "nosniff",
  });
  response.end(request.method === "HEAD" ? undefined : data);
}
