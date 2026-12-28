import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StoredRun } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode";
import type * as vscode from "vscode";
import { DetailsProvider } from "./details.js";
import { provesOpenFile } from "./library-file.js";
import { screenshotLibrary, screenshotUri, screenshotUris } from "./screenshot-assets.js";

const settings = vi.hoisted(() => ({
  home: "",
  listeners: new Set<(event: { affectsConfiguration: (section: string) => boolean }) => void>(),
}));
vi.mock("vscode", () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    Uri: { file, joinPath: (base: { fsPath: string }, ...parts: string[]) => file([base.fsPath, ...parts].join("/")) },
    workspace: {
      getConfiguration: () => ({ get: () => settings.home }),
      workspaceFolders: undefined,
      onDidChangeConfiguration: (listener: Parameters<typeof settings.listeners.add>[0]) => {
        settings.listeners.add(listener);
        return { dispose: () => settings.listeners.delete(listener) };
      },
    },
  };
});

const HEX = "ab".repeat(32);
const REF = `sha256:${HEX}`;
const webview = { asWebviewUri: (uri: vscode.Uri) => Uri.file(`/webview${uri.fsPath}`) };

let root: string;
let home: string;
let library: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "diffpanel-screenshots-")));
  home = join(root, "home");
  library = join(home, "assets");
  mkdirSync(library, { recursive: true });
  settings.home = home;
});

afterEach(() => {
  vi.unstubAllGlobals();
  settings.listeners.clear();
  rmSync(root, { recursive: true, force: true });
});

function put(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fake image");
  return path;
}

const imagePath = (hex: string, extension = "png") => join(library, "sha256", hex.slice(0, 2), `${hex}.${extension}`);

describe("screenshot library", () => {
  it("is the assets folder of the configured home, resolved like the image store resolves it", () => {
    expect(screenshotLibrary(` ${home} `, "/unused")).toBe(library);
    expect(screenshotLibrary("home", root)).toBe(library);
    symlinkSync(home, join(root, "linked-home"), "junction");
    expect(screenshotLibrary(join(root, "linked-home"), "/unused")).toBe(library);
  });

  it("falls back to the default home", () => {
    vi.stubEnv("DIFFPANEL_HOME", home);
    try {
      expect(screenshotLibrary("", "/unused")).toBe(library);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("screenshot refs", () => {
  it.each(["png", "jpg", "webp"])("resolves a stored %s to a webview URI", (extension) => {
    const path = put(imagePath(HEX, extension));
    expect(screenshotUri(webview, library, REF)?.fsPath).toBe(`/webview${path}`);
  });

  it("refuses malformed and traversing refs, even when the file they point at exists", () => {
    put(join(home, "secret.png"));
    for (const ref of ["", HEX, `sha256:${HEX.toUpperCase()}`, `${REF}\n`, "sha256:../../secret", `sha256:../../${HEX}`, `${REF}/../../../secret`]) {
      expect(screenshotUri(webview, library, ref)).toBeNull();
    }
  });

  it("refuses a missing image and a folder with an image's name", () => {
    expect(screenshotUri(webview, library, REF)).toBeNull();
    mkdirSync(imagePath(HEX), { recursive: true });
    expect(screenshotUri(webview, library, REF)).toBeNull();
  });

  it("skips an image whose folder is a file and still resolves the others", () => {
    const path = put(imagePath(HEX));
    const blocked = "cd".repeat(32);
    put(join(library, "sha256", "cd"));
    expect(screenshotUris(webview, library, [`sha256:${blocked}`, REF])).toEqual({ [REF]: `file:///webview${path}` });
  });

  it("refuses a folder link that leads out of the library", () => {
    put(join(root, "outside", `${HEX}.png`));
    mkdirSync(join(library, "sha256"));
    symlinkSync(join(root, "outside"), join(library, "sha256", HEX.slice(0, 2)), "junction");
    expect(screenshotUri(webview, library, REF)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("refuses a file link that leads out of the library", () => {
    const outside = put(join(root, "outside.png"));
    mkdirSync(dirname(imagePath(HEX)), { recursive: true });
    symlinkSync(outside, imagePath(HEX));
    expect(screenshotUri(webview, library, REF)).toBeNull();
  });

  it("maps the refs asked for and leaves out those that do not resolve", () => {
    const path = put(imagePath(HEX));
    expect(screenshotUris(webview, library, [REF, `sha256:${"cd".repeat(32)}`, "sha256:../../secret", 7, null])).toEqual({ [REF]: `file:///webview${path}` });
    expect(screenshotUris(webview, library, REF)).toEqual({});
  });
});

const onSystem = (platform: NodeJS.Platform) => vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));

describe("details panel", () => {
  it("starts without an image resource root when the configured home cannot be resolved", () => {
    settings.home = join(root, "missing-home");
    const { view, messages, receive } = openPanel();
    expect(roots(view)).toEqual(["/fake-extension/dist"]);
    receive({ type: "resolveImages", refs: [REF] });
    expect(messages.at(-1)).toEqual({ type: "images", images: {}, done: true });
  });

  it.runIf(process.platform === "linux")("revokes image access when the canonical home is not valid UTF-8", () => {
    const { view, messages, receive } = openPanel();
    const rawHome = Buffer.concat([Buffer.from(join(root, "home-")), Buffer.from([0xff])]);
    const unicodeHome = join(root, "home-\uFFFD");
    const linkedHome = join(root, "linked-home");
    mkdirSync(unicodeHome);
    mkdirSync(rawHome);
    try {
      symlinkSync(rawHome, linkedHome);
      expect(realpathSync.native(linkedHome, { encoding: "buffer" })).toEqual(rawHome);
      changeHome(linkedHome);
      expect(screenshotLibrary(linkedHome, root)).toBeNull();
      expect(roots(view)).toEqual(["/fake-extension/dist"]);

      messages.length = 0;
      receive({ type: "resolveImages", refs: [REF] });
      receive({ type: "compareImages", before: REF, after: REF });
      // The comparison answers immediately because no file is handed to the worker.
      expect(messages).toEqual([
        { type: "images", images: {}, done: true },
        { type: "comparison", before: REF, after: REF, diff: null },
      ]);

      changeHome(unicodeHome);
      onSystem("win32");
      changeHome(home);
      changeHome(unicodeHome);
      expect(roots(view)).toEqual(["/fake-extension/dist", join(unicodeHome, "assets")]);
    } finally {
      rmSync(rawHome, { recursive: true });
    }
  });

  it.each([
    { system: "win32", folders: () => ["/fake-extension/dist", library], images: "fake-csp-source" },
    { system: "linux", folders: () => ["/fake-extension/dist"], images: "fake-csp-source blob:" },
    { system: "darwin", folders: () => ["/fake-extension/dist"], images: "fake-csp-source blob:" },
  ] as const)("allows only the extension's dist on $system, and the image library where the page gets file addresses", ({ system, folders, images }) => {
    onSystem(system);
    const { provider, view, optionsSet } = openPanel();
    expect(roots(view)).toEqual(folders());
    expect(view.webview.html).toContain(`default-src 'none'; img-src ${images}; style-src`);
    provider.show(fakeSelection);
    expect(optionsSet()).toBe(1);
  });

  it("answers the page on Windows with the URIs of the images it asks for", () => {
    onSystem("win32");
    const path = put(imagePath(HEX));
    const { messages, receive } = openPanel();
    receive({ type: "resolveImages", request: 7, refs: [REF, "sha256:../../secret"] });
    expect(messages.at(-1)).toEqual({ type: "images", request: 7, images: { [REF]: `file:///webview${path}` }, done: true });
  });

  it("reports a missing ref before the next image finishes reading", async () => {
    onSystem("linux");
    const missing = `sha256:${"cd".repeat(32)}`;
    const path = put(imagePath(HEX));
    const { provider, messages, receive } = openPanel();
    let finishRead!: (image: ArrayBuffer) => void;
    const readImage = vi.fn(() => new Promise<ArrayBuffer>((resolve) => { finishRead = resolve; }));
    Object.assign(provider, { readImage });
    messages.length = 0;

    receive({ type: "resolveImages", request: 1, refs: [missing, REF] });
    await vi.waitFor(() => expect(readImage).toHaveBeenCalledWith({ path }));
    expect(messages).toEqual([{ type: "images", request: 1, images: {}, missing: [missing], done: false }]);

    const image = new ArrayBuffer(1);
    finishRead(image);
    await vi.waitFor(() => expect(messages.slice(1)).toEqual([
      { type: "images", request: 1, images: { [REF]: image }, done: false },
      { type: "images", request: 1, images: {}, done: true },
    ]));
  });

  it.runIf(provesOpenFile())("answers only the last request, and tells the page when nothing more comes", async () => {
    put(imagePath(HEX));
    const { messages, receive } = openPanel();
    messages.length = 0;
    receive({ type: "resolveImages", request: 1, refs: [REF, "sha256:../../secret", 7] });
    receive({ type: "resolveImages", request: 2, refs: [REF] });
    await vi.waitFor(() => expect(messages).toEqual([{ type: "images", request: 2, images: {}, done: true }]));
  });

  it.runIf(provesOpenFile())("loads the page again when the home setting changes, and stops answering the page before it", async () => {
    put(imagePath(HEX));
    const { view, messages, receive } = openPanel();
    const { html } = view.webview;
    messages.length = 0;
    receive({ type: "resolveImages", request: 1, refs: [REF] });
    mkdirSync(join(root, "other-home"));
    changeHome(join(root, "other-home"));
    expect(view.webview.html).not.toBe(html);
    receive({ type: "resolveImages", request: 2, refs: [REF] });
    await vi.waitFor(() => expect(messages).toEqual([{ type: "images", request: 2, images: {}, done: true }]));
  });

  it("answers a pair it cannot compare with no comparison", async () => {
    put(imagePath(HEX));
    const { messages, receive } = openPanel();
    messages.length = 0;
    receive({ type: "compareImages", before: REF, after: "sha256:../../secret" });
    await vi.waitFor(() => expect(messages).toEqual([{ type: "comparison", before: REF, after: "sha256:../../secret", diff: null }]));
  });

  it("replaces the library root on Windows when the home setting changes, and sends the selection again when the page is ready", () => {
    onSystem("win32");
    const { provider, view, messages, receive, optionsSet } = openPanel();
    provider.show(fakeSelection);
    const otherLibrary = join(root, "other-home", "assets");
    const path = put(join(otherLibrary, "sha256", HEX.slice(0, 2), `${HEX}.png`));
    changeHome(join(root, "other-home"));
    expect(roots(view)).toEqual(["/fake-extension/dist", otherLibrary]);
    expect(optionsSet()).toBe(2);
    receive({ type: "resolveImages", refs: [REF] });
    expect(messages.at(-1)).toEqual({ type: "images", images: { [REF]: `file:///webview${path}` }, done: true });

    messages.length = 0;
    receive({ type: "ready" });
    expect(messages).toEqual([{ type: "selection", payload: fakeSelection }]);
  });

  it("starts no comparison on Windows, and says there is none", async () => {
    onSystem("win32");
    const other = "cd".repeat(32);
    put(imagePath(HEX));
    put(imagePath(other));
    const { provider, messages, receive } = openPanel();
    const compared = holdComparisons(provider);
    messages.length = 0;
    receive({ type: "compareImages", request: 1, before: REF, after: `sha256:${other}` });
    await vi.waitFor(() => expect(messages).toEqual([{ type: "comparison", request: 1, before: REF, after: `sha256:${other}`, diff: null }]));
    expect(compared).toHaveLength(0);
  });

  it.runIf(provesOpenFile())("does not answer a comparison asked of an earlier library, also when that library is back", async () => {
    const other = "cd".repeat(32);
    const otherHome = join(root, "other-home");
    for (const hex of [HEX, other]) {
      put(imagePath(hex));
      put(join(otherHome, "assets", "sha256", hex.slice(0, 2), `${hex}.png`));
    }
    const { provider, messages, receive } = openPanel();
    const compared = holdComparisons(provider);
    const ask = (request: number) => receive({ type: "compareImages", request, before: REF, after: `sha256:${other}` });
    ask(1);
    changeHome(otherHome);
    ask(2);
    changeHome(home);
    ask(3);
    messages.length = 0;
    expect(compared).toHaveLength(3);
    for (const answer of compared) answer(null);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    // Let any further answer arrive.
    await new Promise((resolve) => setImmediate(resolve));
    expect(messages).toEqual([{ type: "comparison", request: 3, before: REF, after: `sha256:${other}`, diff: null }]);
  });

  it("gives an open page on Windows the new addresses when the home setting changes, without being asked to refresh", () => {
    onSystem("win32");
    put(imagePath(HEX));
    const { provider, view, messages, receive } = openPanel();
    provider.show(fakeSelection);
    // The page: each time it is loaded it says it is ready, and asks for the images of the selection it is sent.
    let loaded = "";
    const runPage = () => {
      if (view.webview.html === loaded) return;
      loaded = view.webview.html;
      messages.length = 0;
      receive({ type: "ready" });
      expect(messages).toEqual([{ type: "selection", payload: fakeSelection }]);
      receive({ type: "resolveImages", request: 1, refs: [REF] });
    };
    runPage();
    expect(messages.at(-1)).toMatchObject({ images: { [REF]: `file:///webview${imagePath(HEX)}` } });

    const otherHome = join(root, "other-home");
    const moved = put(join(otherHome, "assets", "sha256", HEX.slice(0, 2), `${HEX}.png`));
    changeHome(otherHome);
    runPage();
    expect(messages.at(-1)).toEqual({ type: "images", request: 1, images: { [REF]: `file:///webview${moved}` }, done: true });
  });

  it("leaves a disposed view alone", () => {
    const { provider, messages, dispose, optionsSet } = openPanel();
    dispose();
    messages.length = 0;
    changeHome(join(root, "other-home"));
    provider.show(fakeSelection);
    expect(settings.listeners.size).toBe(0);
    expect(optionsSet()).toBe(1);
    expect(messages).toEqual([]);
  });

  it("invalidates the images on a live page without reloading it or sending a tree selection", () => {
    onSystem("win32");
    put(imagePath(HEX));
    const { provider, view, messages, receive } = openPanel();
    provider.show(fakeSelection);
    receive({ type: "ready", refreshImagesInPlace: true });
    const html = view.webview.html;
    const otherHome = join(root, "other-home");
    const moved = put(join(otherHome, "assets", "sha256", HEX.slice(0, 2), `${HEX}.png`));

    messages.length = 0;
    changeHome(otherHome);
    expect(view.webview.html).toBe(html);
    expect(messages).toEqual([{ type: "libraryChanged" }]);
    receive({ type: "resolveImages", request: 2, refs: [REF] });
    expect(messages.at(-1)).toEqual({ type: "images", request: 2, images: { [REF]: `file:///webview${moved}` }, done: true });
  });

  it("resends the same selection identity when Windows resource roots replace the page", () => {
    onSystem("win32");
    put(imagePath(HEX));
    const { provider, view, messages, receive } = openPanel();
    provider.show(fakeSelection);
    const ready = () => receive({ type: "ready", refreshImagesInPlace: true });
    ready();
    const selection = messages.at(-1) as { selectionId: string };
    expect(selection).toMatchObject({ type: "selection", payload: fakeSelection, selectionId: expect.any(String) });

    let options = view.webview.options;
    let replaced = false;
    Object.defineProperty(view.webview, "options", {
      get: () => options,
      set: (next: vscode.WebviewOptions) => {
        replaced = next.localResourceRoots?.at(-1)?.fsPath !== options.localResourceRoots?.at(-1)?.fsPath;
        options = next;
      },
    });
    const otherHome = join(root, "replacement-home");
    const moved = put(join(otherHome, "assets", "sha256", HEX.slice(0, 2), `${HEX}.png`));
    changeHome(otherHome);
    expect(replaced).toBe(true);
    messages.length = 0; // The replacement page did not receive the old page's messages.
    ready();
    expect(messages).toEqual([selection]);
    receive({ type: "resolveImages", request: 3, refs: [REF] });
    expect(messages.at(-1)).toEqual({ type: "images", request: 3, images: { [REF]: `file:///webview${moved}` }, done: true });

    provider.show(fakeSelection);
    expect(messages.at(-1)).toMatchObject({ type: "selection", payload: fakeSelection, selectionId: expect.any(String) });
    expect(messages.at(-1)).not.toEqual(selection);
  });
});

const fakeSelection = { run: { summary: { runId: "fake-run" }, review: null } as unknown as StoredRun };

function changeHome(home: string): void {
  settings.home = home;
  for (const listener of settings.listeners) listener({ affectsConfiguration: (section) => section === "diffpanel.home" });
}

/** Puts comparisons in the test's hands instead of the worker's: one function for each that was started, to answer it. */
function holdComparisons(provider: DetailsProvider): ((diff: null) => void)[] {
  const started: ((diff: null) => void)[] = [];
  Object.assign(provider, { compare: () => new Promise<null>((resolve) => { started.push(resolve); }) });
  return started;
}

function openPanel() {
  const messages: unknown[] = [];
  let options: vscode.WebviewOptions = {};
  let count = 0;
  let receive: (message: unknown) => void = () => {};
  let dispose = () => {};
  const view = {
    onDidDispose: (listener: () => void) => { dispose = listener; },
    webview: {
      ...webview,
      cspSource: "fake-csp-source",
      html: "",
      get options() { return options; },
      set options(value) { options = value; count += 1; },
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; },
      postMessage: async (message: unknown) => messages.push(message),
    },
  } as unknown as vscode.WebviewView;
  const provider = new DetailsProvider(Uri.file("/fake-extension"), async () => {}, async () => {});
  provider.resolveWebviewView(view);
  return { provider, view, messages, receive, dispose, optionsSet: () => count };
}

function roots(view: vscode.WebviewView): string[] {
  return (view.webview.options.localResourceRoots ?? []).map((uri) => uri.fsPath);
}
