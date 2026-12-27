import { join } from "node:path";
import * as vscode from "vscode";
import type { Chapter } from "diffpanel";
import type { StoredRun } from "@diffpanel/storage";
import { screenshotComparer } from "./compare-screenshots.js";
import { screenshotLibrary, screenshotPath, screenshotUris } from "./screenshot-assets.js";

export interface DetailsSelection {
  run: StoredRun;
  chapter?: Chapter;
}

export class DetailsProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private selection: DetailsSelection | undefined;
  private library: string | null | undefined;
  private readonly compare: ReturnType<typeof screenshotComparer>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onOpenItem: (runId: string, itemId: string) => Promise<void>,
    private readonly onOpenDiagram: (runId: string, chapterId?: string) => Promise<void>,
  ) {
    this.compare = screenshotComparer(join(extensionUri.fsPath, "dist", "compare-worker.js"));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.library = undefined;
    this.allowLibrary(view.webview);
    const homeChanges = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("diffpanel.home")) this.allowLibrary(view.webview);
    });
    view.onDidDispose(() => {
      homeChanges.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message: { type?: string; runId?: string; itemId?: string; chapterId?: string; refs?: unknown; before?: unknown; after?: unknown }) => {
      // The page asks for the selection once it listens, so one sent while it was loading is not lost.
      if (message.type === "ready") this.pushSelection();
      if (message.type === "resolveImages") {
        const images = this.library ? screenshotUris(view.webview, this.library, message.refs) : {};
        void view.webview.postMessage({ type: "images", images });
      }
      if (message.type === "compareImages" && typeof message.before === "string" && typeof message.after === "string") {
        void this.sendComparison(view, message.before, message.after);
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
    this.pushSelection();
  }

  /** Answers a pair of refs with their comparison, or with null when there is none. */
  private async sendComparison(view: vscode.WebviewView, before: string, after: string): Promise<void> {
    const [beforePath, afterPath] = [before, after].map((ref) => this.library ? screenshotPath(this.library, ref) : null);
    const diff = beforePath && afterPath ? await this.compare(beforePath, afterPath) : null;
    if (this.view === view) void view.webview.postMessage({ type: "comparison", before, after, diff });
  }

  private pushSelection(): void {
    if (!this.view) return;
    this.allowLibrary(this.view.webview);
    void this.view.webview.postMessage({ type: "selection", payload: this.selection ?? null });
  }

  /**
   * Lets the webview load files from the extension's `dist` and the image library, and nothing else. The options are
   * set again only when the library moved (the `diffpanel.home` setting changed), because setting them reloads the page.
   */
  private allowLibrary(webview: vscode.Webview): void {
    const library = screenshotLibrary(
      vscode.workspace.getConfiguration("diffpanel").get<string>("home", ""),
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? this.extensionUri.fsPath,
    );
    if (library === this.library) return;
    this.library = library;
    const localResourceRoots = [vscode.Uri.joinPath(this.extensionUri, "dist")];
    if (library !== null) localResourceRoots.push(vscode.Uri.file(library));
    webview.options = { enableScripts: true, localResourceRoots };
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
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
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
