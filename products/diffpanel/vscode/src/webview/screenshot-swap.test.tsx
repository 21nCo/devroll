import { Blob as NodeBlob } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import type { GeneratedReview } from "diffpanel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { DetailsProvider } from "../details.js";
import { provesOpenFile } from "../library-file.js";
import { LibraryImagesContext, Screenshots, useLibraryImages, type ScreenshotsBlock } from "./screenshots.js";

// The panel, its worker threads and the page together, while the library's folder becomes a link to another place.

// The page's DOM, before React loads. Vite cannot resolve "vscode", even mocked, in a file whose own environment is jsdom.
await vi.hoisted(async () => {
  const { builtinEnvironments } = await import("vitest/environments");
  await builtinEnvironments.jsdom.setup(globalThis, {});
});

const settings = vi.hoisted(() => ({ home: "", failImageWorkerStart: false }));
vi.mock(import("node:worker_threads"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    Worker: class extends original.Worker {
      constructor(...args: ConstructorParameters<typeof original.Worker>) {
        if (settings.failImageWorkerStart && String(args[0]).endsWith("read-worker.js")) {
          settings.failImageWorkerStart = false;
          throw new Error("Test worker could not start");
        }
        super(...args);
      }
    },
  };
});
vi.mock("vscode", () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    Uri: { file, joinPath: (base: { fsPath: string }, ...parts: string[]) => file([base.fsPath, ...parts].join("/")) },
    workspace: { getConfiguration: () => ({ get: () => settings.home }), onDidChangeConfiguration: () => ({ dispose: () => {} }) },
  };
});

const require = createRequire(import.meta.url);
const { PNG } = createRequire(new URL("../../../storage/package.json", import.meta.url))("pngjs") as {
  PNG: { new (size: { width: number; height: number }): { data: Buffer }; sync: { write(image: object): Buffer } };
};
const png = (red: number) => {
  const image = new PNG({ width: 4, height: 4 });
  image.data = Buffer.from(Array.from({ length: 16 }, () => [red, 0, 0, 255]).flat());
  return PNG.sync.write(image);
};
const OUTSIDE = "fake bytes from outside the library";

/** Instruments the worker's file opens and records reads after an open-time mismatch. */
const swapBeforeOpen = `{
  const fs = require("node:fs");
  const { openSync, readlinkSync, readSync } = fs;
  const root = require("node:path").join(__dirname, "..", "..");
  const comparisonMismatch = __filename.endsWith("/compare-worker.js") && fs.existsSync(root + "/comparison-mismatch");
  let comparisonDescriptor;
  let swapped = false;
  fs.openSync = (path, ...rest) => {
    if (String(path).includes("sha256") && fs.existsSync(root + "/swap-on-open")) {
      if (!fs.existsSync(root + "/aside")) {
        fs.renameSync(root + "/home/assets/sha256", root + "/aside");
        fs.symlinkSync(root + "/outside", root + "/home/assets/sha256");
      }
      swapped = true;
    }
    const descriptor = openSync(path, ...rest);
    if (comparisonMismatch && String(path).includes("sha256")) {
      comparisonDescriptor = descriptor;
      fs.writeFileSync(root + "/comparison-opened", "");
    }
    return descriptor;
  };
  fs.readlinkSync = (path, ...rest) => {
    if (comparisonDescriptor !== undefined && path === "/proc/self/fd/" + comparisonDescriptor) {
      // Model a directory change without redirecting the open away from the test image.
      return Buffer.from(root + "/different-directory/image.png");
    }
    return readlinkSync(path, ...rest);
  };
  fs.readSync = (...args) => {
    if (swapped || args[0] === comparisonDescriptor) fs.appendFileSync(root + "/reads", "read ");
    return readSync(...args);
  };
}`;

let bundles: string;
let root: string;
let page: Root;
let messages: unknown[];
let blobs: Map<string, NodeBlob>;

beforeAll(() => {
  bundles = fs.mkdtempSync(join(tmpdir(), "diffpanel-swap-workers-"));
  const source = fileURLToPath(new URL("..", import.meta.url));
  const options = {
    entryPoints: fs.readdirSync(source).filter((name) => name.endsWith("-worker.ts")).map((name) => join(source, name)),
    outdir: bundles, bundle: true, format: "cjs", platform: "node", logLevel: "error",
    define: { "import.meta.url": "__filename" }, banner: { js: swapBeforeOpen },
  };
  // In its own process: esbuild does not load beside jsdom.
  execFileSync(process.execPath, ["-e", 'require("esbuild").buildSync(JSON.parse(process.argv[1]))', JSON.stringify(options)], { cwd: source });
  fs.copyFileSync(join(dirname(require.resolve("@cwasm/webp")), "webp.wasm"), join(bundles, "webp.wasm"));
});

afterAll(() => fs.rmSync(bundles, { recursive: true, force: true }));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "diffpanel-swap-")));
  settings.home = join(root, "home");
  settings.failImageWorkerStart = false;
  fs.cpSync(bundles, join(root, "extension", "dist"), { recursive: true });
  messages = [];
  blobs = new Map();
  vi.stubGlobal("createImageBitmap", async () => ({}));
  vi.stubGlobal("Blob", NodeBlob);
  URL.createObjectURL = (blob) => {
    const address = `blob:fake-${blobs.size}`;
    blobs.set(address, blob as unknown as NodeBlob);
    return address;
  };
  URL.revokeObjectURL = (address) => { blobs.delete(address); };
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly report: (entries: object[]) => void) {}
    observe() { this.report([{ contentRect: { width: 1000 } }]); }
    disconnect() {}
  });
  document.body.innerHTML = '<div id="root"></div>';
  page = createRoot(document.getElementById("root")!);
});

afterEach(() => {
  page.unmount();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Stores an image, and other bytes under the same name outside the library. */
function put(bytes: Buffer): string {
  const hex = createHash("sha256").update(bytes).digest("hex");
  for (const [folder, content] of [["home/assets/sha256", bytes], ["outside", OUTSIDE]] as const) {
    fs.mkdirSync(join(root, folder, hex.slice(0, 2)), { recursive: true });
    fs.writeFileSync(join(root, folder, hex.slice(0, 2), `${hex}.png`), content);
  }
  return `sha256:${hex}`;
}

function swapFolder(): void {
  fs.renameSync(join(root, "home/assets/sha256"), join(root, "aside"));
  fs.symlinkSync(join(root, "outside"), join(root, "home/assets/sha256"));
}

/** Opens the panel on a review, with the page's messages going to the extension and back. */
function show(shots: ScreenshotsBlock["shots"]): void {
  const block: ScreenshotsBlock = { type: "screenshots", id: "fake-block", title: "Fake page", for: { items: ["fake-item"] }, shots };
  const review = { chapters: [{ visuals: [block] }] } as unknown as GeneratedReview;
  let receive: (message: unknown) => void = () => {};
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` }) as vscode.Uri;
  const view = {
    onDidDispose: () => {},
    webview: {
      asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; },
      postMessage: async (message: unknown) => {
        messages.push(message);
        window.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) }));
        return true;
      },
    },
  } as unknown as vscode.WebviewView;
  new DetailsProvider(file(join(root, "extension")), async () => {}, async () => {}).resolveWebviewView(view);
  messages.length = 0;
  const post = (message: object) => receive(structuredClone(message));
  function Page(): React.JSX.Element {
    return <LibraryImagesContext.Provider value={useLibraryImages(review, post)}><Screenshots block={block} /></LibraryImagesContext.Provider>;
  }
  page.render(<Page />);
}

/** What an `img` shows once the browser loads it. A file address is only opened now. */
async function shown(image: HTMLImageElement): Promise<string> {
  const address = image.getAttribute("src")!;
  const blob = blobs.get(address);
  return blob ? Buffer.from(await blob.arrayBuffer()).toString("latin1") : fs.readFileSync(fileURLToPath(address), "latin1");
}

/** Every string and every run of bytes that the extension posted. */
function posted(): string[] {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") parts.push(value);
    else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) parts.push(Buffer.from(value as ArrayBuffer).toString("latin1"));
    else if (value && typeof value === "object") for (const [key, part] of Object.entries(value)) { parts.push(key); visit(part); }
  };
  visit(messages);
  return parts;
}

function expectNothingFromOutside(): void {
  const parts = posted();
  expect(parts.filter((part) => part.includes(OUTSIDE))).toEqual([]);
  // Neither a file address nor a path.
  expect(parts.filter((part) => part.includes(basename(root)))).toEqual([]);
}

const view = { label: "Fake view", viewport: { width: 4, height: 4 } };
const uses = [
  // A pair that cannot be decoded has no comparison, so both pictures show by themselves.
  { use: "comparison", selector: ".shot-frame img", pictures: () => [png(10), png(200)] },
  { use: "fallback", selector: ".shot-side img", pictures: () => [Buffer.from("fake before"), Buffer.from("fake after")] },
  { use: "thumbnail", selector: ".shot-thumbnail img", pictures: () => [png(10), png(200)] },
];

// Windows gets the file address: Node cannot say there which file is open.
describe.runIf(provesOpenFile()).each(uses)("the $use pictures", ({ use, selector, pictures }) => {
  const images = () => [...document.querySelectorAll<HTMLImageElement>(selector)];

  function open(): Buffer[] {
    const stored = pictures();
    const [before, after] = stored.map(put) as [string, string];
    show(use === "thumbnail"
      ? [{ ...view, id: "one", before, after: null }, { ...view, id: "two", before: null, after }]
      : [{ ...view, id: "one", before, after }]);
    return stored;
  }

  it("are missing when the folder becomes a link between the check and the opening", async () => {
    fs.writeFileSync(join(root, "swap-on-open"), "");
    open();
    await vi.waitFor(() => {
      expect(document.querySelector(".screenshots")).not.toBeNull();
      expect(document.querySelector('[role="status"]')).toBeNull();
    }, 10_000);
    if (!fs.existsSync(join(root, "aside"))) swapFolder();
    expect(await Promise.all([...document.images].map(shown))).toEqual([]);
    expect(document.body.textContent).toContain("image is missing from the library");
    expectNothingFromOutside();
    expect(fs.existsSync(join(root, "reads"))).toBe(false);
  }, 20_000);

  it("are those of the library when the folder becomes a link after they were read", async () => {
    const stored = open();
    await vi.waitFor(() => expect(images()).toHaveLength(2), 10_000);
    if (use === "comparison") expect(document.querySelector("[data-compare-summary]")?.textContent).toContain("100% of pixels changed");
    swapFolder();
    expect(await Promise.all(images().map(shown))).toEqual(stored.map((bytes) => bytes.toString("latin1")));
    expectNothingFromOutside();
  }, 20_000);
});

it.runIf(process.platform === "linux")("keeps both pictures when the comparison opens a file with a different identity", async () => {
  const before = png(10);
  const after = png(200);
  fs.writeFileSync(join(root, "comparison-mismatch"), "");
  show([{ ...view, id: "one", before: put(before), after: put(after) }]);

  await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: "comparison" })), 10_000);
  expect(fs.existsSync(join(root, "comparison-opened"))).toBe(true);
  expect(fs.existsSync(join(root, "reads"))).toBe(false);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Comparison unavailable"), 10_000);
  const images = [...document.querySelectorAll<HTMLImageElement>(".shot-side img")];
  expect(await Promise.all(images.map(shown))).toEqual([before, after].map((bytes) => bytes.toString("latin1")));
  expectNothingFromOutside();
}, 20_000);

it.runIf(provesOpenFile())("shows a missing picture and reads the next picture after a worker start fails", async () => {
  settings.failImageWorkerStart = true;
  const stored = png(200);
  show([{ ...view, id: "one", before: put(png(10)), after: put(stored) }]);

  await vi.waitFor(() => expect(document.body.textContent).toContain("The before image is missing from the library"), 10_000);
  await vi.waitFor(() => expect(document.querySelector('.shot-side img[alt$=", after"]')).not.toBeNull(), 10_000);
  expect(document.querySelector('[role="status"]')).toBeNull();
  const images = [...document.querySelectorAll<HTMLImageElement>(".shot-side img")];
  expect(await Promise.all(images.map(shown))).toEqual([stored.toString("latin1")]);
}, 20_000);
