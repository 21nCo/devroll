import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StoredRun } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode";
import type * as vscode from "vscode";
import { DetailsProvider } from "./details.js";

const settings = vi.hoisted(() => ({ home: "" }));
vi.mock("vscode", () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    Uri: { file, joinPath: (base: { fsPath: string }, ...parts: string[]) => file([base.fsPath, ...parts].join("/")) },
    workspace: {
      getConfiguration: () => ({ get: () => settings.home }),
      workspaceFolders: undefined,
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
    },
  };
});
// The workers are built files. Here every image that is asked for is read.
vi.mock("./screenshot-worker.js", () => ({ screenshotWorker: () => async () => new ArrayBuffer(1) }));

const [first, second] = ["ab", "cd"].map((part) => part.repeat(32)) as [string, string];
const [firstRef, secondRef] = [`sha256:${first}`, `sha256:${second}`];
const selection = {
  run: {
    summary: { runId: "fake-run" },
    review: { chapters: [{ visuals: [{ shots: [{ before: firstRef, after: secondRef }] }] }] },
  } as unknown as StoredRun,
};

let root: string;
const imagePath = (hex: string) => join(root, "assets", "sha256", hex.slice(0, 2), `${hex}.png`);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "diffpanel-gone-images-")));
  settings.home = root;
  for (const hex of [first, second]) {
    mkdirSync(dirname(imagePath(hex)), { recursive: true });
    writeFileSync(imagePath(hex), "fake image");
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function openPanel() {
  const messages: { type: string; refs?: string[]; done?: boolean }[] = [];
  let receive: (message: unknown) => void = () => {};
  const provider = new DetailsProvider(Uri.file("/fake-extension"), async () => {}, async () => {});
  provider.resolveWebviewView({
    onDidDispose: () => {},
    webview: {
      asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; },
      postMessage: async (message: typeof messages[number]) => messages.push(message),
    },
  } as unknown as vscode.WebviewView);
  const ask = async (refs: string[]) => {
    messages.length = 0;
    receive({ type: "resolveImages", request: 1, refs });
    await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({ type: "images", done: true }));
    messages.length = 0;
  };
  return { provider, messages, ask, receive };
}

describe.each(["linux", "win32"] as const)("images that leave the library on %s", (platform) => {
  beforeEach(() => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  });

  it("are reported once when a chapter is opened again", async () => {
    const { provider, messages, ask } = openPanel();
    provider.show(selection);
    await ask([firstRef, secondRef]);
    provider.show(selection);
    expect(messages.map(({ type }) => type)).toEqual(["selection"]);

    rmSync(imagePath(first));
    messages.length = 0;
    provider.show(selection);
    expect(messages).toEqual([{ type: "selection", payload: selection }, { type: "imagesGone", refs: [firstRef] }]);
    messages.length = 0;
    provider.show(selection);
    expect(messages.map(({ type }) => type)).toEqual(["selection"]);
  });

  it("are reported when the page opens a chapter itself, and only those it was given", async () => {
    const { provider, messages, ask, receive } = openPanel();
    provider.show(selection);
    await ask([secondRef]);
    rmSync(imagePath(first));
    receive({ type: "checkImages" });
    expect(messages).toEqual([]);
    rmSync(imagePath(second));
    receive({ type: "checkImages" });
    expect(messages).toEqual([{ type: "imagesGone", refs: [secondRef] }]);
  });

  it("are not reported to a page that was loaded again and holds none", async () => {
    const { provider, messages, ask, receive } = openPanel();
    provider.show(selection);
    await ask([firstRef]);
    rmSync(imagePath(first));
    receive({ type: "ready" });
    expect(messages.map(({ type }) => type)).toEqual(["selection"]);
  });
});
