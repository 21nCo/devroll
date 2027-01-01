// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureScreenshot, RenderSlot } from "./screenshot.js";

const LIMITS = { maxBytes: 1_000_000 };
const stopLoad = (event: Event): void => event.stopImmediatePropagation();

beforeEach(() => {
  // jsdom draws nothing; modern-screenshot asks this once which image types the browser writes.
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,");
});

afterEach(() => {
  document.removeEventListener("load", stopLoad, true);
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function elements(): { element: HTMLElement; bar: HTMLElement } {
  const element = document.body.appendChild(document.createElement("div"));
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 50));
  return { element, bar: document.body.appendChild(document.createElement("div")) };
}

/** A capture whose helper frame's load event is stopped on its way to it, so for the capture it never comes. */
async function captureWithoutLoad() {
  document.addEventListener("load", stopLoad, true);
  const { element, bar } = elements();
  const pick = new AbortController();
  const slot = new RenderSlot();
  const aborts = { added: vi.spyOn(AbortSignal.prototype, "addEventListener"), removed: vi.spyOn(AbortSignal.prototype, "removeEventListener") };
  const capture = captureScreenshot(element, bar, slot, LIMITS, pick.signal);
  const frame = await vi.waitFor(() => {
    const found = document.querySelector("iframe");
    if (!found) throw new Error("no helper frame yet");
    return found;
  });
  // The listener that ends the wait is the last one added.
  const ends = aborts.added.mock.lastCall![1];
  const loads = vi.spyOn(frame, "removeEventListener");
  const noListenerLeft = (): void => {
    expect(loads).toHaveBeenCalledWith("load", ends);
    expect(aborts.removed).toHaveBeenCalledWith("abort", ends);
  };
  return { frame, pick, slot, capture, noListenerLeft };
}

it("takes its helper frame off the page when it is withdrawn while the frame never loads", async () => {
  const { frame, pick, slot, capture, noListenerLeft } = await captureWithoutLoad();

  pick.abort();

  expect(await capture).toEqual({ ok: false, reason: "The screenshot failed: the capture was withdrawn" });
  await vi.waitFor(() => expect(frame.isConnected).toBe(false));
  noListenerLeft();
  (await slot.acquire())();
});

it("goes on without its helper frame when the frame has not loaded after a second", async () => {
  const { frame, pick, capture, noListenerLeft } = await captureWithoutLoad();
  expect(frame.isConnected).toBe(true);

  await vi.waitFor(() => expect(frame.isConnected).toBe(false), { timeout: 2_500 });

  expect(pick.signal.aborted).toBe(false);
  noListenerLeft();
  pick.abort();
  await capture;
});

it("puts its helper frame in the bar, or nowhere when the bar is not in the document", async () => {
  const { element, bar } = elements();
  const root = bar.attachShadow({ mode: "open" });
  const pick = new AbortController();
  const appended = vi.spyOn(Node.prototype, "appendChild");
  const helpers = (): unknown[] => appended.mock.calls.flatMap(([node], index) =>
    // The one modern-screenshot makes itself has an id.
    node instanceof HTMLIFrameElement && !node.id ? [appended.mock.contexts[index]] : []);

  const shown = captureScreenshot(element, bar, new RenderSlot(), LIMITS, pick.signal);
  await vi.waitFor(() => expect(helpers()).toEqual([root]));
  pick.abort();
  await shown;

  bar.remove();
  appended.mockClear();
  // It is measured, so the capture went on; jsdom lays nothing out.
  expect(await captureScreenshot(element, bar, new RenderSlot(), LIMITS)).toEqual({ ok: false, reason: "The screenshot failed: the element's size cannot be measured ( x )" });
  expect(helpers()).toEqual([]);
});
