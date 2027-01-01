// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PickerOptions } from "../picker.js";
import type { ScreenshotResult } from "../screenshot.js";
import { backdropOf, startCaptureChild, type CaptureChild, type CaptureChildOptions } from "./child.js";
import type { SlotState } from "./messages.js";

const PARENT = "http://127.0.0.1:4100";
const NONCE = "nonce-1";
const HASH = `#dp=${NONCE}&parent=${encodeURIComponent(PARENT)}`;
const slot: SlotState = { slot: "hero", variants: ["a", "b"], defaultVariant: "a", activeVariant: "a" };

/** A window that stands for the canvas; `posted` holds what the child sent it. */
function frameWindow(): { view: Window; posted: ReturnType<typeof vi.fn> } {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const view = frame.contentWindow!;
  const posted = vi.fn();
  vi.spyOn(view, "postMessage").mockImplementation(posted);
  return { view, posted };
}

interface Started {
  child: CaptureChild | null;
  /** The window the child takes for its parent. */
  view: Window;
  posted: ReturnType<typeof vi.fn>;
  picker: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; clearPick: ReturnType<typeof vi.fn> };
  /** The callbacks the child gave its picker; set once picking has started. */
  pickerOptions(): PickerOptions;
  /** Delivers a message as the canvas would. */
  receive(body: object, from?: { origin?: string; source?: Window; nonce?: string }): void;
  /** The messages of one type the child sent, without their envelope. */
  sent(type: string): Record<string, unknown>[];
  notifySlots(): void;
}

function start(overrides: Partial<CaptureChildOptions> = {}): Started {
  const { view, posted } = frameWindow();
  const picker = { start: vi.fn(), stop: vi.fn(), clearPick: vi.fn() };
  let given: PickerOptions | undefined;
  const listeners = new Set<() => void>();
  const child = startCaptureChild({
    getSlots: () => [slot],
    subscribeSlots: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readSourceLocation: () => ({ path: "src/Hero.svelte", line: 4, column: 3 }),
    createPicker: (options) => {
      given = options;
      return picker;
    },
    page: { hash: HASH, parent: view },
    ...overrides,
  });
  return {
    child,
    view,
    posted,
    picker,
    pickerOptions: () => given!,
    receive(body, from = {}) {
      window.dispatchEvent(new MessageEvent("message", {
        data: { dp: 1, nonce: from.nonce ?? NONCE, ...body }, origin: from.origin ?? PARENT, source: from.source ?? view,
      }));
    },
    sent: (type) => posted.mock.calls.map(([message]) => message as Record<string, unknown>).filter((message) => message.type === type),
    notifySlots: () => listeners.forEach((listener) => listener()),
  };
}

let running: Started[] = [];
const started = (overrides?: Partial<CaptureChildOptions>): Started => {
  const one = start(overrides);
  running.push(one);
  return one;
};

beforeEach(() => {
  vi.stubGlobal("CSS", { escape: (value: string) => value }); // jsdom has none
  document.title = "Hero";
  document.body.innerHTML = '<main><button data-testid="save">Save</button></main>';
});

afterEach(() => {
  for (const one of running) one.child?.dispose();
  running = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("startCaptureChild", () => {
  it("does nothing at the top level, without the fragment, or for a parent that may not frame it", () => {
    const { view } = frameWindow();
    expect(started({ page: { hash: HASH, parent: null } }).child).toBeNull();
    expect(started({ page: { hash: "#dp=nonce-1", parent: view } }).child).toBeNull();
    expect(started({ page: { hash: "", parent: view } }).child).toBeNull();
    const remote = `#dp=${NONCE}&parent=${encodeURIComponent("https://canvas.example")}`;
    expect(started({ page: { hash: remote, parent: view } }).child).toBeNull();
    expect(started({ page: { hash: HASH, parent: view }, allowedParentOrigins: ["http://127.0.0.1:9"] }).child).toBeNull();
  });

  it("accepts a parent on another host only when it is listed", () => {
    const { view, posted } = frameWindow();
    const remote = `#dp=${NONCE}&parent=${encodeURIComponent("https://canvas.example")}`;
    const one = started({ page: { hash: remote, parent: view }, allowedParentOrigins: ["https://canvas.example"] });
    expect(one.child).not.toBeNull();
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ type: "ready" }), "https://canvas.example");
  });

  it("says it is ready, to the parent's origin only, and again when greeted", () => {
    const one = started();
    expect(one.posted).toHaveBeenCalledExactlyOnceWith(
      { dp: 1, nonce: NONCE, type: "ready", slots: [slot], documentHeight: 0, title: "Hero" }, PARENT,
    );
    one.receive({ type: "hello" });
    expect(one.sent("ready")).toHaveLength(2);
  });

  it("reports the bottom of the content root as the page's height, and the document's height when the root has no box", () => {
    const root = document.querySelector("main")!;
    const box = vi.spyOn(root, "getBoundingClientRect").mockReturnValue({ height: 77.2, bottom: 85.2 } as DOMRect);
    const one = started({ contentRoot: () => root });
    expect(one.sent("ready")[0]).toMatchObject({ documentHeight: 86 });
    box.mockReturnValue({ height: 0, bottom: 0 } as DOMRect);
    one.receive({ type: "hello" });
    expect(one.sent("ready")[1]).toMatchObject({ documentHeight: 0 });
  });

  it("ignores a message from another origin, another window, with another nonce or without the envelope", () => {
    const one = started();
    const other = frameWindow().view;
    one.receive({ type: "pick-start" }, { origin: "http://127.0.0.1:4101" });
    one.receive({ type: "pick-start" }, { origin: "https://evil.example" });
    one.receive({ type: "pick-start" }, { source: other });
    one.receive({ type: "pick-start" }, { nonce: "guess" });
    window.dispatchEvent(new MessageEvent("message", { data: { type: "pick-start" }, origin: PARENT, source: one.view }));
    one.receive({ type: "launch" });
    expect(one.picker.start).not.toHaveBeenCalled();
    expect(one.posted).toHaveBeenCalledOnce();
  });

  it("reports hover and pick, and leaves picking on Escape", () => {
    const one = started();
    const button = document.querySelector("button")!;
    one.receive({ type: "pick-start" });
    expect(one.picker.start).toHaveBeenCalledOnce();
    const options = one.pickerOptions();
    expect(options.host.shadowRoot).toBe(options.container);

    const target = {
      selector: '[data-testid="save"]', textExcerpt: "Save", boundingBox: { x: 0, y: 0, width: 0, height: 0 },
      sourceLocation: { path: "src/Hero.svelte", line: 4, column: 3 },
    };
    options.onHover!(button);
    options.onHover!(null);
    expect(one.sent("hover").map((message) => message.target)).toEqual([target, null]);

    expect(options.onPick(button)).toBe(true);
    expect(one.sent("picked")).toEqual([{ dp: 1, nonce: NONCE, type: "picked", target, pageUrl: location.href.split("#")[0] }]);

    expect(options.onEscape(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
    expect(one.picker.stop).toHaveBeenCalledOnce();
    expect(one.sent("pick-cancelled")).toHaveLength(1);

    // Outside a pick, an Escape the page left alone goes to the parent; one the page used does not.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(one.sent("escape")).toHaveLength(1);
    const used = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    used.preventDefault();
    window.dispatchEvent(used);
    expect(one.sent("escape")).toHaveLength(1);

    one.receive({ type: "pick-stop" });
    expect(one.picker.stop).toHaveBeenCalledTimes(2);
  });

  it("refuses a pick no selector can name", () => {
    const one = started();
    one.receive({ type: "pick-start" });
    expect(one.pickerOptions().onPick(document.createElement("p"))).toBe(false);
    expect(one.sent("picked")).toHaveLength(0);
    expect(one.sent("error")).toHaveLength(1);
  });

  it("captures the picked element, or the one a selector names, as base64", async () => {
    const png = new NodeBlob([Uint8Array.of(1, 2, 3)], { type: "image/png" }) as unknown as Blob;
    const capture = vi.fn(async (): Promise<ScreenshotResult> => ({ ok: true, png, scale: 1 }));
    const one = started({ capture });
    const button = document.querySelector("button")!;

    one.receive({ type: "capture", requestId: "capture-1", selector: null });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(1));
    expect(one.sent("captured")[0]).toMatchObject({ requestId: "capture-1", pngBase64: null, reason: "No element is picked." });

    one.receive({ type: "pick-start" });
    one.pickerOptions().onPick(button);
    one.receive({ type: "pick-stop" });
    one.receive({ type: "capture", requestId: "capture-2", selector: null });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(2));
    expect(one.sent("captured")[1]).toMatchObject({ requestId: "capture-2", pngBase64: "AQID", reason: null });
    expect(capture).toHaveBeenLastCalledWith(button, one.pickerOptions().host);

    one.receive({ type: "capture", requestId: "capture-3", selector: "main" });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(3));
    expect(capture).toHaveBeenLastCalledWith(document.querySelector("main"), one.pickerOptions().host);

    one.receive({ type: "clear-pick" });
    expect(one.picker.clearPick).toHaveBeenCalledOnce();
    one.receive({ type: "capture", requestId: "capture-4", selector: null });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(4));
    expect(one.sent("captured")[3]).toMatchObject({ requestId: "capture-4", pngBase64: null });
  });

  it("answers a capture that cannot be made with the reason", async () => {
    const capture = vi.fn(async (): Promise<ScreenshotResult> => ({ ok: false, reason: "The screenshot failed: the element has no visible area" }));
    const one = started({ capture });
    one.receive({ type: "capture", requestId: "capture-1", selector: "aside" });
    one.receive({ type: "capture", requestId: "capture-2", selector: "][" });
    one.receive({ type: "capture", requestId: "capture-3", selector: "button" });
    capture.mockRejectedValueOnce(new Error("out of memory"));
    one.receive({ type: "capture", requestId: "capture-4", selector: "button" });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(4));
    const reasons = Object.fromEntries(one.sent("captured").map((message) => [message.requestId, message.reason]));
    expect(reasons).toEqual({
      "capture-1": "No element matches the selector.",
      "capture-2": "No element matches the selector.",
      "capture-3": "The screenshot failed: the element has no visible area",
      "capture-4": "out of memory",
    });
    expect(one.sent("captured").every((message) => message.pngBase64 === null)).toBe(true);
  });

  it("sends the slots when they change, and nothing once disposed", () => {
    const one = started();
    one.notifySlots();
    expect(one.sent("slots")).toEqual([{ dp: 1, nonce: NONCE, type: "slots", slots: [slot] }]);
    one.child!.dispose();
    one.notifySlots();
    one.receive({ type: "hello" });
    expect(one.posted).toHaveBeenCalledTimes(2);
  });
});

describe("backdropOf", () => {
  it("is the nearest background that is not transparent, or null without one", () => {
    document.body.innerHTML = '<section style="background-color: rgb(10, 12, 10)"><div style="background-color: rgba(0, 0, 0, 0)"><h1>Title</h1></div></section><p>Bare</p>';
    expect(backdropOf(document.querySelector("h1")!)).toBe("rgb(10, 12, 10)");
    expect(backdropOf(document.querySelector("p")!)).toBeNull();
  });
});

describe("the height of a page that is as tall as its frame", () => {
  const frameHeight = window.innerHeight;
  let height = 0;
  let resized: () => void = () => undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(document.documentElement, "getBoundingClientRect").mockImplementation(() => ({ height }) as DOMRect);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.innerHeight = frameHeight;
  });

  /** Gives the frame every height the page asks for, as a tile does, and returns those heights. */
  function follow(page: Started, heightAt: (frame: number) => number, first?: number): number[] {
    let read = first === undefined ? 0 : page.sent("resized").length;
    for (let round = 0; round < 12; round += 1) {
      const asked = page.sent("resized").slice(read);
      read += asked.length;
      if (round > 0 && asked.length === 0) break;
      const next = asked.at(-1)?.documentHeight ?? (round === 0 ? first ?? page.sent("ready")[0]!.documentHeight : null);
      window.innerHeight = next as number;
      const before = height;
      height = heightAt(window.innerHeight);
      window.dispatchEvent(new Event("resize"));
      if (height !== before) resized();
      vi.advanceTimersByTime(1000);
    }
    return page.sent("resized").map(({ documentHeight }) => documentHeight as number);
  }

  it("does not grow with a frame it only fills", () => {
    window.innerHeight = 640;
    height = 704;
    const asked = follow(started(), (frame) => frame + 64);
    expect(asked.at(-1)).toBe(640);
    expect(Math.max(...asked)).toBeLessThan(800);
  });

  it("does not stay as low as the empty page it was before its first content", () => {
    window.innerHeight = 640;
    height = 0;
    const page = started();
    window.innerHeight = 48;
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(1000);
    height = 48 + 64;
    resized();
    vi.advanceTimersByTime(1000);
    const asked = follow(page, (frame) => frame + 64, 112);
    expect(asked.at(-1)).toBe(640);
    expect(Math.max(...asked)).toBeLessThan(800);
  });

  /** A page measured while empty, whose tile is a strip by the time its content comes. */
  function emptyAtFirst(): Started {
    window.innerHeight = 640;
    height = 0;
    const page = started();
    window.innerHeight = 48;
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(1000);
    height = 48;
    resized();
    vi.advanceTimersByTime(1000);
    return page;
  }

  /** Goes on from the height the page asked for last. */
  const followOn = (page: Started, heightAt: (frame: number) => number) => follow(page, heightAt, page.sent("resized").at(-1)!.documentHeight as number);

  it("does not stay a strip when it is exactly as tall as its frame", () => {
    expect(followOn(emptyAtFirst(), (frame) => frame)).toEqual([640]);
  });

  it("stays low when its content is as low as the strip", () => {
    expect(followOn(emptyAtFirst(), () => 48)).toEqual([640, 48]);
  });

  it("gets the height of low content that arrived while the frame grew", () => {
    window.innerHeight = 48;
    height = 300;
    expect(follow(started(), () => 600).at(-1)).toBe(600);
  });

  it("still grows with its content while the frame grows", () => {
    window.innerHeight = 640;
    height = 1000;
    const asked = follow(started(), () => 2500);
    expect(asked.at(-1)).toBe(2500);
  });
});

describe("a page that shows another one in a frame", () => {
  function framed() {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const page = frame.contentDocument!;
    page.body.innerHTML = '<img data-testid="face">';
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({ left: 100, top: 20 } as DOMRect);
    const at = vi.fn<(x: number, y: number) => Element>(() => page.querySelector("img")!);
    page.elementFromPoint = at;
    return { frame, page, at };
  }
  const click = () => new MouseEvent("click", { clientX: 130, clientY: 25 });

  it("finds the element at the same spot in it, its whole page beside its content, and says what the page knows of it", () => {
    const { frame, page, at } = framed();
    const one = started({ pickFrame: () => frame, aboutOf: (element) => (element.localName === "img" ? "badge" : null) });
    one.receive({ type: "pick-start" });
    const { elementOf, onPick } = one.pickerOptions();
    const face = elementOf!(click())!;
    expect(at).toHaveBeenCalledWith(30, 5);
    onPick(face);
    expect(one.sent("picked")[0]).toMatchObject({ target: { selector: '[data-testid="face"]' }, about: "badge" });
    at.mockReturnValue(page.documentElement);
    expect(elementOf!(click())).toBe(page.body);
    onPick(page.body);
    expect(one.sent("picked")[1]).not.toHaveProperty("about");
    expect(elementOf!(new KeyboardEvent("keydown", { key: "Enter" }))).toBeNull();
  });

  it("picks and draws nothing once the frame is given up, and never an element of the page itself", async () => {
    const { frame, page } = framed();
    let shown: HTMLIFrameElement | null = frame;
    const capture = vi.fn(() => Promise.resolve<ScreenshotResult>({ ok: false, reason: "not drawn" }));
    const one = started({ pickFrame: () => shown, capture });
    one.receive({ type: "pick-start" });
    one.pickerOptions().onPick(page.querySelector("img")!);
    one.receive({ type: "capture", requestId: "first", selector: null });
    one.receive({ type: "capture", requestId: "outer", selector: '[data-testid="save"]' });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(2));
    expect(capture).toHaveBeenCalledOnce();
    shown = null;
    expect(one.pickerOptions().elementOf!(click())).toBeNull();
    one.receive({ type: "capture", requestId: "left", selector: null });
    await vi.waitFor(() => expect(one.sent("captured")).toHaveLength(3));
    expect(capture).toHaveBeenCalledOnce();
  });
});
