import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReviewFile, ReviewItem } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { activate } from "./extension.js";
import type { ItemNode } from "./model.js";

const editor = vi.hoisted(() => ({
  commands: new Map<string, (node: unknown) => Promise<void>>(),
  openTextDocument: vi.fn(async (uri: { fsPath: string }) => ({ uri })),
  showTextDocument: vi.fn(async () => {}),
  showErrorMessage: vi.fn(),
}));

vi.mock("vscode", () => {
  const disposable = { dispose: () => {} };
  return {
    Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
    Range: class {
      constructor(readonly startLine: number, readonly startCharacter: number, readonly endLine: number, readonly endCharacter: number) {}
    },
    commands: {
      executeCommand: async () => {},
      registerCommand: (name: string, run: (node: unknown) => Promise<void>) => {
        editor.commands.set(name, run);
        return disposable;
      },
    },
    window: {
      createTreeView: () => ({ ...disposable, onDidChangeSelection: () => disposable }),
      registerWebviewViewProvider: () => disposable,
      showErrorMessage: editor.showErrorMessage,
      showTextDocument: editor.showTextDocument,
    },
    workspace: {
      openTextDocument: editor.openTextDocument,
      registerTextDocumentContentProvider: () => disposable,
    },
  };
});
// Only the command under test runs: the review list and the panels need the CLI and a webview.
vi.mock("./cli.js", () => ({ DiffpanelCli: class {} }));
vi.mock("./content.js", () => ({ DiffpanelContentProvider: class {} }));
vi.mock("./details.js", () => ({ DetailsProvider: class {} }));
vi.mock("./diagram-editor.js", () => ({ DiagramEditor: class {} }));
vi.mock("./tree.js", () => ({
  ReviewTreeProvider: class {
    async refresh() {}
    startPolling() {}
  },
}));

let root: string;
let repository: string;

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffpanel-working-file-")));
  repository = join(root, "repository");
  mkdirSync(repository);
  vi.clearAllMocks();
  await activate({ extensionPath: "/fake-extension", extensionUri: {}, subscriptions: [] } as unknown as vscode.ExtensionContext);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Open Working File", () => {
  it("opens a file with the reviewed lines selected", async () => {
    const path = put(join(repository, "src", "example.ts"));
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);
  });

  it("opens a file in a linked folder at its real location in the repository", async () => {
    const path = put(join(repository, "packages", "example", "example.ts"));
    link(join(repository, "packages", "example"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts" });
    expectOpened(path);
  });

  it("opens a file of a repository that is reached through a link", async () => {
    const path = put(join(repository, "example.ts"));
    link(repository, join(root, "linked-repository"));
    await openWorkingFile({ filePath: "example.ts" }, join(root, "linked-repository"));
    expectOpened(path);
  });

  it("opens the previous path of a renamed file when the current path is missing", async () => {
    const path = put(join(repository, "previous.ts"));
    await openWorkingFile({ filePath: "current.ts", oldPath: "previous.ts" });
    expectOpened(path);
  });

  it("refuses a file in a folder linked out of the repository", async () => {
    // The sibling's name starts with the repository's name.
    put(join(root, "repository-outside", "example.ts"));
    link(join(root, "repository-outside"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts" });
    expectRefused(join("linked", "example.ts"));
  });

  it("refuses a current path linked out of the repository even when the previous path is inside", async () => {
    put(join(root, "outside", "example.ts"));
    put(join(repository, "previous.ts"));
    link(join(root, "outside"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts", oldPath: "previous.ts" });
    expectRefused(join("linked", "example.ts"));
  });

  it("refuses a current path missing from a folder linked out of the repository even when the previous path is inside", async () => {
    mkdirSync(join(root, "outside"));
    put(join(repository, "previous.ts"));
    link(join(root, "outside"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts", oldPath: "previous.ts" });
    expectRefused(join("linked", "example.ts"));
  });

  it("opens the previous path when the current path is missing from a folder linked inside the repository", async () => {
    const path = put(join(repository, "previous.ts"));
    mkdirSync(join(repository, "packages"));
    link(join(repository, "packages"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts", oldPath: "previous.ts" });
    expectOpened(path);
  });

  it("refuses the previous path of a renamed file when it is linked out of the repository", async () => {
    put(join(root, "outside", "previous.ts"));
    link(join(root, "outside"), join(repository, "linked"));
    await openWorkingFile({ filePath: "current.ts", oldPath: "linked/previous.ts" });
    expectRefused(join("linked", "previous.ts"));
  });

  it("refuses a link to nothing even when the previous path is inside", async () => {
    put(join(repository, "previous.ts"));
    link(join(repository, "missing"), join(repository, "linked"));
    await openWorkingFile({ filePath: "linked/example.ts", oldPath: "previous.ts" });
    expectRefused(join("linked", "example.ts"));
  });

  it("shows nothing when a folder becomes a link out of the repository while the editor reads the file", async () => {
    const path = put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"));
    editor.openTextDocument.mockImplementationOnce(async (uri) => {
      renameSync(join(repository, "src"), join(repository, "moved"));
      link(join(root, "outside"), join(repository, "src"));
      return { uri };
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expect(editor.openTextDocument.mock.calls).toEqual([[{ scheme: "file", fsPath: path }]]);
    expect(editor.showErrorMessage.mock.calls).toEqual([["Working file is linked out of the reviewed repository, or to nothing: src/example.ts"]]);
    expect(editor.showTextDocument).not.toHaveBeenCalled();
  });

  it("says when neither path exists", async () => {
    await openWorkingFile({ filePath: "current.ts", oldPath: "previous.ts" });
    expect(editor.showErrorMessage.mock.calls).toEqual([["Working file no longer exists: current.ts"]]);
    expect(editor.openTextDocument).not.toHaveBeenCalled();
  });
});

function put(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fake one\nfake two\nfake three\nfake four\n");
  return path;
}

/** Links a folder; on Windows as a junction, which needs no extra rights. */
function link(target: string, path: string): void {
  symlinkSync(target, path, "junction");
}

async function openWorkingFile(paths: Pick<ReviewFile, "filePath"> & Partial<ReviewFile>, repositoryRoot = repository): Promise<void> {
  const file = { id: "fake-file", oldPath: null, ...paths } as ReviewFile;
  const item = { id: "fake-item", newStart: 2, newLines: 2 } as ReviewItem;
  await editor.commands.get("diffpanel.openWorkingFile")?.({ type: "item", run: { repositoryRoot }, file, item } as ItemNode);
}

function expectOpened(path: string): void {
  const uri = { scheme: "file", fsPath: path };
  expect(editor.showErrorMessage).not.toHaveBeenCalled();
  expect(editor.openTextDocument.mock.calls).toEqual([[uri]]);
  expect(editor.showTextDocument.mock.calls).toEqual([[{ uri }, {
    preview: false,
    selection: { startLine: 1, startCharacter: 0, endLine: 2, endCharacter: Number.MAX_SAFE_INTEGER },
  }]]);
}

function expectRefused(path: string): void {
  expect(editor.showErrorMessage.mock.calls).toEqual([[`Working file is linked out of the reviewed repository, or to nothing: ${path}`]]);
  expect(editor.openTextDocument).not.toHaveBeenCalled();
  expect(editor.showTextDocument).not.toHaveBeenCalled();
}
