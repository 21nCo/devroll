import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDiffpanelHome, type StoredRun } from "@diffpanel/storage";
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
 * The webview URI of a stored image, or null when the ref is malformed or does not name a regular file inside the
 * library. A link anywhere below the home is refused, so the file served is always the one at the library's own path.
 */
export function screenshotUri(webview: Pick<vscode.Webview, "asWebviewUri">, library: string, ref: string): vscode.Uri | null {
  const hex = REF_PATTERN.exec(ref)?.[1];
  if (!hex) return null;
  for (const extension of EXTENSIONS) {
    const path = join(library, "sha256", hex.slice(0, 2), `${hex}.${extension}`);
    if (realPath(path) === path && isFile(path)) return webview.asWebviewUri(vscode.Uri.file(path));
  }
  return null;
}

/** The webview URI of every image the run's chapters name, by ref. A ref that does not resolve is left out. */
export function screenshotUris(webview: Pick<vscode.Webview, "asWebviewUri">, library: string, run: StoredRun): Record<string, string> {
  const refs = new Set((run.review?.chapters ?? []).flatMap((chapter) =>
    (chapter.visuals ?? []).flatMap((block) => block.shots.flatMap(({ before, after }) => [before, after]))));
  const uris: Record<string, string> = {};
  for (const ref of refs) {
    const uri = ref && screenshotUri(webview, library, ref);
    if (ref && uri) uris[ref] = uri.toString();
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

function isFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}
