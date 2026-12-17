import { readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { invalidRequest, notFound, type LocalDaemonInfo, type LocalRouteContext } from "@devroll/local-daemon";

const placeholder = Buffer.from(
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Diffpanel</title>' +
  '<main><h1>Diffpanel</h1><p>The review interface will appear here when the web package is available.</p></main></html>',
);
const types = new Map([
  [".js", "text/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".webp", "image/webp"], [".woff2", "font/woff2"],
]);

async function asset(root: string, path: string): Promise<Buffer | null> {
  try {
    const canonicalRoot = await realpath(root);
    const file = await realpath(join(canonicalRoot, path));
    const child = relative(canonicalRoot, file);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return null;
    return await readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw error;
  }
}

export async function servePage(
  route: "page" | "asset", { request, response, headers, params }: LocalRouteContext<LocalDaemonInfo>, root: string,
) {
  let type = "text/html; charset=utf-8";
  let data: Buffer;
  if (route === "page") {
    data = await asset(root, "index.html") ?? placeholder;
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
    if (!media) throw notFound();
    const file = await asset(root, path.slice(1));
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
    "x-content-type-options": "nosniff",
  });
  response.end(request.method === "HEAD" ? undefined : data);
}
