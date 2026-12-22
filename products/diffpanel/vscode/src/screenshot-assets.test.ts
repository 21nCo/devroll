import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StoredRun } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode";
import type * as vscode from "vscode";
import { DetailsProvider } from "./details.js";
import { screenshotLibrary, screenshotUri, screenshotUris } from "./screenshot-assets.js";

const settings = vi.hoisted(() => ({ home: "" }));
vi.mock("vscode", () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    Uri: { file, joinPath: (base: { fsPath: string }, ...parts: string[]) => file([base.fsPath, ...parts].join("/")) },
    workspace: { getConfiguration: () => ({ get: () => settings.home }), workspaceFolders: undefined },
  };
});

const HEX = "ab".repeat(32);
const OTHER_HEX = "cd".repeat(32);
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

afterEach(() => rmSync(root, { recursive: true, force: true }));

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

  it("maps the refs a run's chapters name and leaves out those that do not resolve", () => {
    const path = put(imagePath(HEX));
    expect(screenshotUris(webview, library, fakeRun())).toEqual({ [REF]: `file:///webview${path}` });
    expect(screenshotUris(webview, library, { ...fakeRun(), review: null })).toEqual({});
  });
});

describe("details panel", () => {
  it("allows only the extension's dist and the image library, and sends image URIs with the selection", () => {
    const path = put(imagePath(HEX));
    const { provider, view, messages, optionsSet } = openPanel();

    expect(roots(view)).toEqual(["/fake-extension/dist", library]);
    expect(view.webview.html).toContain("default-src 'none'; img-src fake-csp-source; style-src");

    const run = fakeRun();
    provider.show({ run });
    expect(messages.at(-1)).toEqual({ type: "selection", payload: { run }, images: { [REF]: `file:///webview${path}` } });
    expect(optionsSet()).toBe(1);
  });

  it("replaces the library root when the home setting changes", () => {
    const { provider, view, optionsSet } = openPanel();
    settings.home = join(root, "other-home");
    provider.show({ run: fakeRun() });
    expect(roots(view)).toEqual(["/fake-extension/dist", join(root, "other-home", "assets")]);
    expect(optionsSet()).toBe(2);
  });
});

function openPanel() {
  const messages: unknown[] = [];
  let options: vscode.WebviewOptions = {};
  let count = 0;
  const view = {
    webview: {
      ...webview,
      cspSource: "fake-csp-source",
      html: "",
      get options() { return options; },
      set options(value) { options = value; count += 1; },
      onDidReceiveMessage: () => undefined,
      postMessage: async (message: unknown) => messages.push(message),
    },
  } as unknown as vscode.WebviewView;
  const provider = new DetailsProvider(Uri.file("/fake-extension"), async () => {}, async () => {});
  provider.resolveWebviewView(view);
  return { provider, view, messages, optionsSet: () => count };
}

function roots(view: vscode.WebviewView): string[] {
  return (view.webview.options.localResourceRoots ?? []).map((uri) => uri.fsPath);
}

function fakeRun(): StoredRun {
  const shot = { id: "fake-shot", label: "Fake", viewport: { width: 1, height: 1 }, before: null, after: REF };
  const visuals = [{ type: "screenshots", id: "fake", title: "Fake", for: { items: ["fake-item"] }, shots: [shot, { ...shot, id: "missing", before: `sha256:${OTHER_HEX}` }] }];
  return { review: { chapters: [{ id: "fake-chapter", visuals }, { id: "no-visuals" }] } } as unknown as StoredRun;
}
