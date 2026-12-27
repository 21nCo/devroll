import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDiffpanelHome } from "@diffpanel/storage";
import * as vscode from "vscode";

const REF_PATTERN = /^sha256:([0-9a-f]{64})$/;
/** The file extensions the image library gives PNG, JPEG and WebP images. */
const EXTENSIONS = ["png", "jpg", "webp"];

/**
 * The image library's folder, `<home>/assets`, in the home the CLI uses: the `diffpanel.home` setting, or the default
 * home. A relative home is read from `workingDirectory`, where the CLI runs.
 */
export function screenshotLibrary(configuredHome: string, workingDirectory: string): string {
  const home = resolve(workingDirectory, configuredHome.trim() || defaultDiffpanelHome());
  return join(realPath(home) ?? home, "assets");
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
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Whether a regular file is at exactly this path, with no link on the way. */
function isUnlinkedFile(path: string): boolean {
  try {
    return realpathSync(path) === path && lstatSync(path).isFile();
  } catch {
    return false;
  }
}
