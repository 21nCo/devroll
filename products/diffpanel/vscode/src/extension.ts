import { basename } from "node:path";
import * as vscode from "vscode";
import { REVIEW_TITLE_MAX_LENGTH, type ReviewFile, type ReviewItem } from "diffpanel";
import { DiffpanelCli } from "./cli.js";
import { DiffpanelContentProvider } from "./content.js";
import { DetailsProvider } from "./details.js";
import { DiagramEditor } from "./diagram-editor.js";
import type { ChapterNode, ItemNode, ReviewTreeNode, RunNode } from "./model.js";
import { readAtLocation, resolveWorkingFile } from "./repository-file.js";
import { ReviewTreeProvider } from "./tree.js";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const cli = new DiffpanelCli(context.extensionPath);
  const content = new DiffpanelContentProvider(cli);
  const tree = new ReviewTreeProvider(cli);
  const diagrams = new DiagramEditor(context.extensionUri, (runId, itemId) => openItemById(tree, runId, itemId));
  const details = new DetailsProvider(context.extensionUri, async (runId, itemId) => {
    await openItemById(tree, runId, itemId);
  }, async (runId, chapterId) => diagrams.open(await tree.getStoredRun(runId), chapterId));
  const treeView = vscode.window.createTreeView("diffpanel.reviews", {
    treeDataProvider: tree,
    showCollapseAll: true,
  });
  await vscode.commands.executeCommand("setContext", "diffpanel.showingArchived", false);

  context.subscriptions.push(
    cli,
    tree,
    diagrams,
    treeView,
    vscode.workspace.registerTextDocumentContentProvider("diffpanel", content),
    vscode.window.registerWebviewViewProvider("diffpanel.details", details, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("diffpanel.refresh", async () => {
      content.clear();
      await tree.refresh();
    }),
    vscode.commands.registerCommand("diffpanel.showArchivedReviews", async () => {
      await tree.showArchived(true);
      await vscode.commands.executeCommand("setContext", "diffpanel.showingArchived", true);
    }),
    vscode.commands.registerCommand("diffpanel.hideArchivedReviews", async () => {
      await tree.showArchived(false);
      await vscode.commands.executeCommand("setContext", "diffpanel.showingArchived", false);
    }),
    vscode.commands.registerCommand("diffpanel.archiveReview", async (node: RunNode | undefined) => {
      if (!node) {
        void vscode.window.showInformationMessage("Use the archive action on a review in the Diffpanel panel.");
        return;
      }
      await tree.setArchived(node.run.runId, true);
    }),
    vscode.commands.registerCommand("diffpanel.unarchiveReview", async (node: RunNode | undefined) => {
      if (!node) {
        void vscode.window.showInformationMessage("Show archived reviews, then use the restore action on a review.");
        return;
      }
      await tree.setArchived(node.run.runId, false);
    }),
    vscode.commands.registerCommand("diffpanel.renameReview", async (node: RunNode | undefined) => {
      if (!node) {
        void vscode.window.showInformationMessage("Use Rename Review on a review in the Diffpanel panel.");
        return;
      }
      const title = await vscode.window.showInputBox({
        title: "Rename Diffpanel review",
        prompt: "Shown in the Diffpanel review list.",
        value: node.run.reviewTitle,
        validateInput: (value) => {
          const trimmed = value.trim();
          if (!trimmed) return "Enter a review title.";
          if (trimmed.length > REVIEW_TITLE_MAX_LENGTH) {
            return `Title must be ${REVIEW_TITLE_MAX_LENGTH} characters or fewer.`;
          }
          return undefined;
        },
      });
      if (title === undefined) return;
      await tree.setTitle(node.run.runId, title.trim());
    }),
    vscode.commands.registerCommand("diffpanel.openRun", async (node: RunNode | ChapterNode) => {
      const stored = await tree.getStoredRun(node.run.runId);
      details.show({ run: stored, ...(node.type === "chapter" ? { chapter: node.chapter } : {}) });
    }),
    vscode.commands.registerCommand("diffpanel.openItem", async (node: ItemNode) => {
      await openReviewItem(node.run.runId, node.file, node.item);
      const stored = await tree.getStoredRun(node.run.runId);
      details.show({ run: stored, chapter: node.chapter });
    }),
    vscode.commands.registerCommand("diffpanel.openWorkingFile", async (node: ItemNode | undefined) => {
      if (!node) {
        void vscode.window.showInformationMessage("Use the open-file action on a review item in the Diffpanel panel.");
        return;
      }
      const run = lastOpening.then(() => openWorkingFile(node));
      lastOpening = run.catch(() => {});
      try {
        await run;
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      }
    }),
    vscode.commands.registerCommand("diffpanel.copySkillPrompt", async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const prompt = root
        ? `Use $diffpanel-chapters to generate and publish a Diffpanel review for ${root}.`
        : "Use $diffpanel-chapters to generate and publish a Diffpanel review for the current repository.";
      await vscode.env.clipboard.writeText(prompt);
      void vscode.window.showInformationMessage("Diffpanel skill prompt copied.");
    }),
    treeView.onDidChangeSelection(async (event) => {
      const node: ReviewTreeNode | undefined = event.selection[0];
      if (!node || (node.type !== "run" && node.type !== "chapter")) return;
      const stored = await tree.getStoredRun(node.run.runId);
      details.show({ run: stored, ...(node.type === "chapter" ? { chapter: node.chapter } : {}) });
    }),
  );

  await tree.refresh(false);
  tree.startPolling();
}

export function deactivate(): void {}

/** Open Working File runs one at a time: a document that one run still checks must not count as open for the next. */
let lastOpening: Promise<void> = Promise.resolve();

async function openWorkingFile(node: ItemNode): Promise<void> {
  const location = await resolveWorkingFile(node.run.repositoryRoot, node.file);
  if (location === null) throw new Error(`Working file no longer exists: ${node.file.filePath}`);
  const openBefore = new Set(vscode.workspace.textDocuments);
  const unconfirmed = `Working file could not be confirmed inside the reviewed repository: ${node.file.filePath}`;
  const before = await readAtLocation(location).catch(() => { throw new Error(unconfirmed); });
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(location));
  const loadedNow = !openBefore.has(document) || refusedDocuments.has(document);
  const result = await checkDocument(location, document, loadedNow, before);
  if (result === "unproven") {
    if (loadedNow) refusedDocuments.add(document);
    throw new Error(unconfirmed);
  }
  refusedDocuments.delete(document);
  if (result === "changed") throw new Error(`Working file changed while it was being opened. Try again: ${node.file.filePath}`);
  await vscode.window.showTextDocument(document, {
    preview: false,
    selection: selectionFor(node.item, node.item.newStart ? "after" : "before"),
  });
}

/**
 * The editor keeps a refused document for a while and returns it again: it does not count as open before until its text
 * is known to come from the checked location. A document that was open before is never marked.
 */
const refusedDocuments = new WeakSet<vscode.TextDocument>();

/**
 * Whether `location` still holds a file at exactly that path and, for a document loaded now, whether it has the text of
 * that file. The editor looks the path up itself and does not say which file it read, so only the text can show that it
 * is not from a folder linked there meanwhile. A document that was open before was not read now: its text can be older
 * than the file or have unsaved edits, and the editor updates it when it is shown. The file counts as changed only when
 * the document has the text of `before`, the bytes read at `location` just before the editor opened it.
 */
async function checkDocument(
  location: string, document: vscode.TextDocument, loadedNow: boolean, before: Buffer,
): Promise<"confirmed" | "changed" | "unproven"> {
  try {
    const after = await readAtLocation(location);
    if (!loadedNow || await hasText(document, after)) return "confirmed";
    return await hasText(document, before) ? "changed" : "unproven";
  } catch {
    return "unproven";
  }
}

async function hasText(document: vscode.TextDocument, bytes: Buffer): Promise<boolean> {
  const text = await vscode.workspace.decode(bytes, { encoding: document.encoding });
  return comparable(text) === comparable(document.getText());
}

/** The editor drops a byte order mark and gives every line of a document the same ending. */
function comparable(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

async function openItemById(tree: ReviewTreeProvider, runId: string, itemId: string): Promise<void> {
  const stored = await tree.getStoredRun(runId);
  for (const file of stored.manifest.files) {
    const item = file.items.find((candidate) => candidate.id === itemId);
    if (item) {
      await openReviewItem(runId, file, item);
      return;
    }
  }
  throw new Error(`Unknown review item ${itemId}.`);
}

async function openReviewItem(
  runId: string,
  file: ReviewFile,
  item: ReviewItem,
): Promise<void> {
  const after = contentUri(runId, file, "after");
  if (file.status === "snapshot") {
    const document = await vscode.workspace.openTextDocument(after);
    await vscode.window.showTextDocument(document, {
      preview: true,
      selection: selectionFor(item, "after"),
    });
    return;
  }
  const before = contentUri(runId, file, "before");
  await vscode.commands.executeCommand(
    "vscode.diff",
    before,
    after,
    `${basename(file.filePath)} — Diffpanel`,
    { preview: true, selection: selectionFor(item, item.newStart ? "after" : "before") },
  );
}

function contentUri(runId: string, file: ReviewFile, side: "before" | "after"): vscode.Uri {
  const path = `/${side}/${file.filePath}`;
  return vscode.Uri.from({
    scheme: "diffpanel",
    path,
    query: new URLSearchParams({ run: runId, file: file.id, side }).toString(),
  });
}

function selectionFor(item: ReviewItem, side: "before" | "after"): vscode.Range {
  const start = side === "after" ? item.newStart : item.oldStart;
  const lines = side === "after" ? item.newLines : item.oldLines;
  const zeroBasedStart = Math.max(0, (start ?? 1) - 1);
  const zeroBasedEnd = Math.max(zeroBasedStart, zeroBasedStart + Math.max(1, lines ?? 1) - 1);
  return new vscode.Range(zeroBasedStart, 0, zeroBasedEnd, Number.MAX_SAFE_INTEGER);
}
