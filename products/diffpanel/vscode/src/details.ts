import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as vscode from "vscode";
import type { Chapter } from "diffpanel";
import type { StoredRun } from "@diffpanel/storage";
import { screenshotRefsInGeneratedReview } from "../../storage/src/screenshot-refs.js";
import { provesOpenFile } from "./library-file.js";
import { screenshotLibrary, screenshotPath, screenshotUris } from "./screenshot-assets.js";
import type { ScreenshotDiff } from "./screenshot-diff.js";
import { screenshotWorker } from "./screenshot-worker.js";

export interface DetailsSelection {
  run: StoredRun;
  chapter?: Chapter;
}

export class DetailsProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private selection: DetailsSelection | undefined;
  private selectionId: string | undefined;
  private library: string | null | undefined;
  private refreshImagesInPlace = false;
  /** Counts the libraries the page was given. What was asked of an earlier one is not answered. */
  private generation = 0;
  /** The page's last request for images. An earlier one is not answered any further. */
  private imageRequest: unknown;
  /** The refs of the images the page was given since it was loaded. */
  private readonly given = new Set<string>();
  private readonly readImage: (job: { path: string }) => Promise<ArrayBuffer | null>;
  private readonly compare: (job: { before: string; after: string }) => Promise<ScreenshotDiff | null>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onOpenItem: (runId: string, itemId: string) => Promise<void>,
    private readonly onOpenDiagram: (runId: string, chapterId?: string) => Promise<void>,
  ) {
    this.readImage = screenshotWorker(join(extensionUri.fsPath, "dist", "read-worker.js"));
    this.compare = screenshotWorker(join(extensionUri.fsPath, "dist", "compare-worker.js"));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.library = undefined;
    this.refreshImagesInPlace = false;
    this.allowLibrary(view.webview);
    const homeChanges = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("diffpanel.home")) this.allowLibrary(view.webview);
    });
    view.onDidDispose(() => {
      homeChanges.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message: { type?: string; refreshImagesInPlace?: boolean; runId?: string; itemId?: string; chapterId?: string; request?: unknown; refs?: unknown; before?: unknown; after?: unknown }) => {
      if (this.view !== view) return;
      // The page asks for the selection once it listens, so one sent while it was loading is not lost.
      if (message.type === "ready") {
        this.refreshImagesInPlace = message.refreshImagesInPlace === true;
        this.given.clear();
        this.pushSelection();
      }
      if (message.type === "checkImages") this.reportGoneImages();
      if (message.type === "resolveImages") void this.sendImages(view, message.request, message.refs);
      if (message.type === "compareImages" && typeof message.before === "string" && typeof message.after === "string") {
        void this.sendComparison(view, message.request, message.before, message.after);
      }
      if (message.type === "openDiagram" && typeof message.runId === "string" && message.runId === this.selection?.run.summary.runId
        && (message.chapterId === undefined || typeof message.chapterId === "string")) {
        void this.onOpenDiagram(message.runId, message.chapterId).catch((error: unknown) => {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        });
      }
      if (message.type === "openItem" && message.runId && message.itemId) {
        void this.onOpenItem(message.runId, message.itemId).catch((error: unknown) => {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        });
      }
    });
    this.pushSelection();
  }

  show(selection: DetailsSelection): void {
    this.selection = selection;
    this.selectionId = randomUUID();
    this.pushSelection();
  }

  /**
   * Answers a request with the images themselves, one after the other. A path would be opened by the editor later, when a
   * folder on the way can be a link to another place. Where the system cannot say which file is open, the page gets the
   * file addresses instead. Report missing refs as they resolve while more reads are pending. The last answer is
   * `done`, and what it still lacks is missing.
   */
  private async sendImages(view: vscode.WebviewView, request: unknown, refs: unknown): Promise<void> {
    const { library, generation } = this;
    this.imageRequest = request;
    const send = (images: Record<string, string | ArrayBuffer>, done: boolean, missing?: string[]) =>
      view.webview.postMessage({ type: "images", request, images, done, ...(missing && { missing }) });
    if (library && provesOpenFile()) {
      const isCurrent = () => this.view === view && this.imageRequest === request && this.generation === generation;
      const queued = Array.isArray(refs) ? refs : [];
      for (const [index, ref] of queued.entries()) {
        if (typeof ref !== "string") continue;
        const path = screenshotPath(library, ref);
        const image = path === null ? null : await this.readImage({ path });
        if (!isCurrent()) return;
        if (image) {
          this.given.add(ref);
          await send({ [ref]: image }, false);
        } else if (index < queued.length - 1) {
          await send({}, false, [ref]);
        }
        if (!isCurrent()) return;
      }
      void send({}, true);
      return;
    }
    const uris = library ? screenshotUris(view.webview, library, refs) : {};
    for (const ref of Object.keys(uris)) this.given.add(ref);
    void send(uris, true);
  }

  /**
   * Tells the page which images of the review shown it was given and the library no longer has. The page asks only for
   * images it does not hold, so it would go on showing these.
   */
  private reportGoneImages(): void {
    const review = this.selection?.run.review;
    if (!this.view || !review || this.given.size === 0) return;
    const { library } = this;
    const shown = new Set(screenshotRefsInGeneratedReview(review).map(({ ref }) => ref));
    const refs = [...shown].filter((ref) => this.given.has(ref) && !(library && screenshotPath(library, ref)));
    if (refs.length === 0) return;
    for (const ref of refs) this.given.delete(ref);
    void this.view.webview.postMessage({ type: "imagesGone", refs });
  }

  /**
   * Answers a pair of refs with their comparison, or with null when there is none. Where the system cannot say which file
   * is open, no comparison is possible, so none is started.
   */
  private async sendComparison(view: vscode.WebviewView, request: unknown, before: string, after: string): Promise<void> {
    const { generation } = this;
    const library = provesOpenFile() ? this.library : null;
    const [beforePath, afterPath] = [before, after].map((ref) => library ? screenshotPath(library, ref) : null);
    const diff = beforePath && afterPath ? await this.compare({ before: beforePath, after: afterPath }) : null;
    if (this.view === view && this.generation === generation) void view.webview.postMessage({ type: "comparison", request, before, after, diff });
  }

  private pushSelection(): void {
    if (!this.view) return;
    this.allowLibrary(this.view.webview);
    const selectionId = this.refreshImagesInPlace ? this.selectionId : undefined;
    void this.view.webview.postMessage({
      type: "selection",
      payload: this.selection ?? null,
      ...(selectionId && { selectionId }),
    });
    this.reportGoneImages();
  }

  /**
   * Lets the webview load files from the extension's `dist`, and from the image library only where it gets file addresses.
   * When the library moves, the page clears its image cache and asks for the current review's images again.
   */
  private allowLibrary(webview: vscode.Webview): void {
    const library = screenshotLibrary(
      vscode.workspace.getConfiguration("diffpanel").get<string>("home", ""),
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? this.extensionUri.fsPath,
    );
    if (library === this.library) return;
    const moved = this.library !== undefined;
    this.library = library;
    this.generation += 1;
    const localResourceRoots = [vscode.Uri.joinPath(this.extensionUri, "dist")];
    if (library !== null && !provesOpenFile()) localResourceRoots.push(vscode.Uri.file(library));
    webview.options = { enableScripts: true, localResourceRoots };
    if (!moved) return;
    this.given.clear();
    if (this.refreshImagesInPlace) {
      void webview.postMessage({ type: "libraryChanged" });
    } else {
      // A page that cannot handle a library change needs new HTML to drop its old addresses.
      webview.html = this.html(webview);
    }
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css"));
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `<!doctype html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}${provesOpenFile() ? " blob:" : ""}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
          <link rel="stylesheet" href="${style}" />
          <title>Diffpanel Review Details</title>
        </head>
        <body>
          <div id="root"></div>
          <script nonce="${nonce}" src="${script}"></script>
        </body>
      </html>`;
  }
}
