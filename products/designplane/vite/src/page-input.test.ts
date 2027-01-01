import { PAGE_INPUT_LIMITS, readPageInput, type PageInputMessage } from "@designplane/core";
import { describe, expect, it } from "vitest";
import { LIMITS, linkedPath, pageScrolls, startPageInput } from "./page-input.js";

class FakeElement { scrollTop = 0; scrollLeft = 0; scrollWidth = 100; clientWidth = 100; constructor(public scrollHeight: number, public clientHeight: number, public overflowY = "visible") {} }

function fakeView(root: FakeElement, body = new FakeElement(100, 100)) {
  (globalThis as { Element?: unknown }).Element = FakeElement;
  return { innerHeight: root.clientHeight, innerWidth: 100, document: { scrollingElement: root, body }, getComputedStyle: (node: FakeElement) => ({ overflowY: node.overflowY, overflowX: "visible" }) } as unknown as Window;
}
const path = (...nodes: FakeElement[]) => nodes as unknown as EventTarget[];

describe("pageScrolls", () => {
  it("leaves scrolling to the canvas on a page that shows all of itself", () => {
    expect(pageScrolls([], 0, 40, fakeView(new FakeElement(800, 800)))).toBe(false);
  });

  it("keeps it on a taller page until the page's end", () => {
    const root = new FakeElement(2000, 800);
    expect(pageScrolls([], 0, 40, fakeView(root))).toBe(true);
    expect(pageScrolls([], 0, -40, fakeView(root))).toBe(false);
    root.scrollTop = 1200;
    expect(pageScrolls([], 0, 40, fakeView(root))).toBe(false);
  });

  it("keeps it for a scrolling box under the pointer, up to its end", () => {
    const box = new FakeElement(500, 200, "auto");
    const view = fakeView(new FakeElement(800, 800));
    expect(pageScrolls(path(box), 0, 40, view)).toBe(true);
    box.scrollTop = 300;
    expect(pageScrolls(path(box), 0, 40, view)).toBe(false);
  });

  it("does not count a page whose document may not scroll", () => {
    const root = new FakeElement(2000, 800, "hidden");
    expect(pageScrolls([], 0, 40, fakeView(root))).toBe(false);
  });
});

describe("linkedPath", () => {
  class FakeAnchor { target = ""; attributes = new Set(["href"]); constructor(readonly href: string) {} hasAttribute(name: string) { return this.attributes.has(name); }
    get origin() { return new URL(this.href).origin; } get pathname() { return new URL(this.href).pathname; } get search() { return new URL(this.href).search; } get hash() { return new URL(this.href).hash; } }
  (globalThis as { HTMLAnchorElement?: unknown }).HTMLAnchorElement = FakeAnchor;
  const view = { location: new URL("http://127.0.0.1:7462/app?tab=1") } as unknown as Window;
  const click = (href: string, change: object = {}, link = new FakeAnchor(href)) => ({ button: 0, defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, composedPath: () => [{}, link], ...change }) as unknown as MouseEvent;

  it("names the page of the app a plain click leads to", () => {
    expect(linkedPath(click("http://127.0.0.1:7462/changelog?from=app#top"), view)).toBe("/changelog?from=app#top");
  });

  it("leaves every other click to the page", () => {
    expect(linkedPath(click("http://127.0.0.1:7462/a", { defaultPrevented: true }), view)).toBeNull();
    expect(linkedPath(click("http://127.0.0.1:7462/a", { metaKey: true }), view)).toBeNull();
    expect(linkedPath(click("https://example.com/a"), view)).toBeNull();
    expect(linkedPath(click("http://127.0.0.1:7462/app?tab=1#part"), view)).toBeNull();
    const elsewhere = new FakeAnchor("http://127.0.0.1:7462/a");
    elsewhere.target = "_blank";
    expect(linkedPath(click("", {}, elsewhere), view)).toBeNull();
    expect(linkedPath({ ...click(""), composedPath: () => [{}] } as unknown as MouseEvent, view)).toBeNull();
  });

  it("leaves a link the canvas would not take to the browser", () => {
    expect(linkedPath(click(`http://127.0.0.1:7462/${"a".repeat(LIMITS.path)}`), view)).toBeNull();
    expect(linkedPath(click("http://127.0.0.1:7462//example.com"), view)).toBeNull();
  });
});

describe("startPageInput", () => {
  it("knows the contract's limits", () => {
    expect(LIMITS).toEqual(PAGE_INPUT_LIMITS);
  });

  it("sends only messages the contract takes, also for a wheel step beyond its limits, and stops when asked", () => {
    const page = new FakeElement(800, 800);
    const view = Object.assign(new EventTarget(), fakeView(page)) as unknown as Window & { document: { activeElement: unknown; body: unknown } };
    view.document.activeElement = view.document.body;
    const sent: PageInputMessage[] = [];
    const stop = startPageInput((message) => sent.push(message), view);
    const fire = (type: string, fields: object) => view.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), fields));
    fire("pointerdown", {});
    fire("wheel", { clientX: -4, clientY: 20, deltaX: 0, deltaY: 90_000, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false });
    fire("keydown", { code: "Space" });
    fire("keyup", { code: "Space" });
    expect(sent).toEqual([
      { type: "press" }, { type: "wheel", x: 0, y: 20, deltaX: 0, deltaY: LIMITS.delta, zoom: false }, { type: "space", held: true }, { type: "space", held: false },
    ]);
    for (const message of sent) expect(readPageInput({ dp: 1, nonce: "n", ...message }, "n")).toEqual(message);
    stop();
    fire("pointerdown", {});
    expect(sent).toHaveLength(4);
  });
});
