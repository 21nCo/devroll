import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import * as vscode from "vscode";
import { isUnlinkedFile } from "./library-file.js";

const REF_PATTERN = /^sha256:([0-9a-f]{64})$/;
/** The file extensions the image library gives PNG, JPEG and WebP images. */
const EXTENSIONS = ["png", "jpg", "webp"];

/**
 * The image library's folder, `<home>/assets`, in the home the CLI uses: the `diffpanel.home` setting, or the default
 * home. A relative home is read from `workingDirectory`, where the CLI runs. An unresolved home has no library.
 */
export function screenshotLibrary(configuredHome: string, workingDirectory: string): string | null {
  const home = realPath(resolve(workingDirectory, configuredHome.trim() || defaultDiffpanelHome()));
  return home === null ? null : join(home, "assets");
}

/**
 * The file of a stored image, or null when the ref is malformed or does not name a regular file inside the library. A
 * link anywhere below the home is refused, so the file read is always the one at the library's own path.
 */
export function screenshotPath(library: string, ref: string): string | null {
  const hex = REF_PATTERN.exec(ref)?.[1];
  if (!hex) return null;
  for (const extension of EXTENSIONS) {
    const path = join(library, "sha256", hex.slice(0, 2), `${hex}.${extension}`);
    if (isUnlinkedFile(path)) return path;
  }
  return null;
}

/** The webview URI of a stored image, or null when `screenshotPath` finds no file for the ref. */
export function screenshotUri(webview: Pick<vscode.Webview, "asWebviewUri">, library: string, ref: string): vscode.Uri | null {
  const path = screenshotPath(library, ref);
  return path === null ? null : webview.asWebviewUri(vscode.Uri.file(path));
}

/** The webview URIs of the refs a webview asked for, by ref. Anything that does not resolve is left out. */
export function screenshotUris(webview: Pick<vscode.Webview, "asWebviewUri">, library: string, refs: unknown): Record<string, string> {
  const uris: Record<string, string> = {};
  for (const ref of Array.isArray(refs) ? refs : []) {
    const uri = typeof ref === "string" ? screenshotUri(webview, library, ref) : null;
    if (uri) uris[ref] = uri.toString();
  }
  return uris;
}

function realPath(path: string): string | null {
  try {
    if (process.platform !== "linux") return realpathSync(path);
    // Linux pathnames can contain non-UTF-8 bytes. Refuse a name whose decoded form could identify another folder.
    const bytes = realpathSync.native(path, { encoding: "buffer" });
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? text : null;
  } catch {
    return null;
  }
}
