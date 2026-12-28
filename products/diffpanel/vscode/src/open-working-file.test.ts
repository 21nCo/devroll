import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReviewFile, ReviewItem } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { activate } from "./extension.js";
import type { ItemNode } from "./model.js";

const editor = vi.hoisted(() => ({
  commands: new Map<string, (node: unknown) => Promise<void>>(),
  openTextDocument: vi.fn(),
  showTextDocument: vi.fn(async () => {}),
  showErrorMessage: vi.fn(),
  textDocuments: [] as unknown[],
  afterResolve: undefined as (() => void) | undefined,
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
      decode: async (bytes: Uint8Array, { encoding }: { encoding: string }) => new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes),
      openTextDocument: editor.openTextDocument,
      get textDocuments() { return [...editor.textDocuments]; },
      registerTextDocumentContentProvider: () => disposable,
    },
  };
});
vi.mock("./repository-file.js", async (original) => {
  const real = await original<typeof import("./repository-file.js")>();
  return {
    ...real,
    resolveWorkingFile: async (...args: Parameters<typeof real.resolveWorkingFile>) => {
      const location = await real.resolveWorkingFile(...args);
      editor.afterResolve?.();
      return location;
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
  editor.textDocuments.length = 0;
  editor.afterResolve = undefined;
  editor.openTextDocument.mockImplementation(async (uri: Uri) => load(uri));
  await activate({ extensionPath: "/fake-extension", extensionUri: {}, subscriptions: [] } as unknown as vscode.ExtensionContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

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
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => {
      linkOutside();
      return load(uri);
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("shows nothing when the folder is a link out of the repository only while the editor reads the file", async () => {
    const path = put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"), "fake outside text\n");
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => {
      linkOutside();
      const document = load(uri);
      expect(document.getText()).toBe("fake outside text\n");
      rmSync(join(repository, "src"));
      renameSync(join(repository, "moved"), join(repository, "src"));
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("checks the path of the open file on a system that cannot say which file is open", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const path = put(join(repository, "src", "example.ts"));
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);

    vi.clearAllMocks();
    // The same text, so only where the file is can refuse it.
    put(join(root, "outside", "example.ts"));
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => {
      linkOutside();
      return load(uri);
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("opens a file with a byte order mark, mixed line endings and another encoding", async () => {
    const path = put(join(repository, "example.ts"), Buffer.from("\uFEFFfake one\r\nfake two\nfake thr\u00e9e\r\n", "utf16le"));
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => load(uri, "utf-16le"));
    await openWorkingFile({ filePath: "example.ts" });
    expectOpened(path);
  });

  it.each([
    ["older text than the file", { isDirty: false }],
    ["unsaved edits", { isDirty: true }],
  ])("opens a file that is already open in the editor with %s", async (_, state) => {
    const path = put(join(repository, "example.ts"));
    const document = { ...load({ fsPath: path }), ...state, uri: { scheme: "file", fsPath: path }, getText: () => "fake other text\n" };
    editor.textDocuments.push(document);
    editor.openTextDocument.mockResolvedValueOnce(document);
    await openWorkingFile({ filePath: "example.ts" });
    expectOpened(path);
  });

  it("shows nothing when the folder of an open document becomes a link out of the repository", async () => {
    const path = put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"));
    const document = load({ fsPath: path });
    editor.textDocuments.push(document);
    editor.openTextDocument.mockImplementationOnce(async () => {
      linkOutside();
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("refuses a refused document again while the editor still holds it", async () => {
    const path = put(join(repository, "src", "example.ts"));
    const document = { ...load({ fsPath: path }), getText: () => "fake outside text\n" };
    editor.openTextDocument.mockImplementation(async () => {
      editor.textDocuments.push(document);
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);

    editor.openTextDocument.mockClear();
    editor.showErrorMessage.mockClear();
    expect(editor.textDocuments).toEqual([document]);
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it.each([
    ["older text than the file", { isDirty: false }],
    ["unsaved edits", { isDirty: true }],
  ])("opens a refused document with %s once its text was confirmed", async (_, state) => {
    const path = put(join(repository, "src", "example.ts"));
    let text = "fake outside text\n";
    const document = { ...load({ fsPath: path }), uri: { scheme: "file", fsPath: path }, getText: () => text };
    editor.openTextDocument.mockResolvedValue(document);
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);

    editor.textDocuments.push(document);
    text = readFileSync(path, "utf8");
    vi.clearAllMocks();
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);

    text = "fake other text\n";
    Object.assign(document, state);
    vi.clearAllMocks();
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);
  });

  it("says that the file changed when it is saved after the editor read it", async () => {
    const path = put(join(repository, "src", "example.ts"));
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => {
      const document = load(uri);
      put(path, "fake saved text\n");
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path, "Working file changed while it was being opened. Try again: src/example.ts");
  });

  it("does not say that the file changed when the editor read another file and the file was saved", async () => {
    const path = put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"), "fake outside text\n");
    editor.openTextDocument.mockImplementationOnce(async () => {
      const document = load({ fsPath: join(root, "outside", "example.ts") });
      put(path, "fake saved text\n");
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("does not say that the file changed when its folder leads out of the repository afterwards", async () => {
    const path = put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"), "fake outside text\n");
    editor.openTextDocument.mockImplementationOnce(async (uri: Uri) => {
      const document = load(uri);
      linkOutside();
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);
  });

  it("opens the file when it is tried again while the editor still holds the earlier text", async () => {
    const path = put(join(repository, "src", "example.ts"));
    const document = { ...load({ fsPath: path }), uri: { scheme: "file", fsPath: path } };
    editor.openTextDocument.mockImplementationOnce(async () => {
      put(path, "fake saved text\n");
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path, "Working file changed while it was being opened. Try again: src/example.ts");

    vi.clearAllMocks();
    editor.textDocuments.push(document);
    editor.openTextDocument.mockResolvedValueOnce(document);
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);
  });

  it("opens an open document with unsaved edits again after its location could not be confirmed once", async () => {
    const path = put(join(repository, "src", "example.ts"));
    const document = { ...load({ fsPath: path }), isDirty: true, uri: { scheme: "file", fsPath: path }, getText: () => "fake unsaved text\n" };
    editor.textDocuments.push(document);
    editor.openTextDocument.mockImplementationOnce(async () => {
      renameSync(path, join(root, "away.ts"));
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    expectNotShown(path);

    renameSync(join(root, "away.ts"), path);
    vi.clearAllMocks();
    editor.openTextDocument.mockResolvedValueOnce(document);
    await openWorkingFile({ filePath: "src/example.ts" });
    expectOpened(path);
  });

  it("shows nothing when a second run starts before the first has refused the document", async () => {
    const path = put(join(repository, "src", "example.ts"));
    const document = { ...load({ fsPath: path }), getText: () => "fake outside text\n" };
    let second: Promise<void> | undefined;
    editor.openTextDocument.mockResolvedValue(document);
    editor.openTextDocument.mockImplementationOnce(async () => {
      editor.textDocuments.push(document);
      second = openWorkingFile({ filePath: "src/example.ts" });
      await new Promise((done) => setTimeout(done, 50));
      return document;
    });
    await openWorkingFile({ filePath: "src/example.ts" });
    await second;
    expect(editor.openTextDocument).toHaveBeenCalledTimes(2);
    expect(editor.showErrorMessage).toHaveBeenCalledTimes(2);
    expect(editor.showTextDocument).not.toHaveBeenCalled();
  });

  it("does not ask the editor when the folder is a link out of the repository before the file is read", async () => {
    put(join(repository, "src", "example.ts"));
    put(join(root, "outside", "example.ts"));
    editor.afterResolve = linkOutside;
    await openWorkingFile({ filePath: "src/example.ts" });
    expect(editor.showErrorMessage.mock.calls).toEqual([["Working file could not be confirmed inside the reviewed repository: src/example.ts"]]);
    expect(editor.openTextDocument).not.toHaveBeenCalled();
    expect(editor.showTextDocument).not.toHaveBeenCalled();
  });

  it("says when neither path exists", async () => {
    await openWorkingFile({ filePath: "current.ts", oldPath: "previous.ts" });
    expect(editor.showErrorMessage.mock.calls).toEqual([["Working file no longer exists: current.ts"]]);
    expect(editor.openTextDocument).not.toHaveBeenCalled();
  });
});

type Uri = { fsPath: string };

function put(path: string, content: string | Buffer = "fake one\nfake two\nfake three\nfake four\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** Reads the file by its path as the editor does: without the byte order mark and with one kind of line ending. */
function load(uri: Uri, encoding = "utf-8") {
  const text = new TextDecoder(encoding).decode(readFileSync(uri.fsPath));
  const ending = text.includes("\r\n") ? "\r\n" : "\n";
  return { uri, encoding, isDirty: false, getText: () => text.replace(/\r\n|\n/g, ending) };
}

/** Puts a link to the outside folder in the place of the reviewed one. */
function linkOutside(): void {
  renameSync(join(repository, "src"), join(repository, "moved"));
  link(join(root, "outside"), join(repository, "src"));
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
  expect(editor.showTextDocument.mock.calls).toEqual([[expect.objectContaining({ uri }), {
    preview: false,
    selection: { startLine: 1, startCharacter: 0, endLine: 2, endCharacter: Number.MAX_SAFE_INTEGER },
  }]]);
}

function expectNotShown(
  path: string,
  message = "Working file could not be confirmed inside the reviewed repository: src/example.ts",
): void {
  expect(editor.openTextDocument.mock.calls).toEqual([[{ scheme: "file", fsPath: path }]]);
  expect(editor.showErrorMessage.mock.calls).toEqual([[message]]);
  expect(editor.showTextDocument).not.toHaveBeenCalled();
}

function expectRefused(path: string): void {
  expect(editor.showErrorMessage.mock.calls).toEqual([[`Working file is linked out of the reviewed repository, or to nothing: ${path}`]]);
  expect(editor.openTextDocument).not.toHaveBeenCalled();
  expect(editor.showTextDocument).not.toHaveBeenCalled();
}
