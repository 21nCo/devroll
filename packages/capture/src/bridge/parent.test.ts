// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureChildMessage } from "./messages.js";
import { createCaptureParent, type CaptureParent } from "./parent.js";

const ORIGIN = "http://localhost:5173";
const NONCE = "nonce-1";

function open() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  // The tile's page has loaded: the window is at the tile's origin, not this page's.
  Object.defineProperty(iframe.contentWindow!, "origin", { value: ORIGIN, configurable: true });
  const posted = vi.fn();
  vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(posted);
  const received: CaptureChildMessage[] = [];
  const parent = createCaptureParent({ iframe, origin: ORIGIN, nonce: NONCE, onMessage: (message) => received.push(message) });
  const fromFrame = (body: object, from: { origin?: string; source?: Window | null; nonce?: string } = {}): void => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { dp: 1, nonce: from.nonce ?? NONCE, ...body }, origin: from.origin ?? ORIGIN,
      source: from.source === undefined ? iframe.contentWindow : from.source,
    }));
  };
  return { iframe, posted, received, parent, fromFrame };
}

let parents: CaptureParent[] = [];
const opened = () => {
  const one = open();
  parents.push(one.parent);
  return one;
};

afterEach(() => {
  for (const parent of parents) parent.dispose();
  parents = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("createCaptureParent", () => {
  it("greets the frame at once and each time it loads, to its origin only", () => {
    const { iframe, posted } = opened();
    expect(posted).toHaveBeenCalledExactlyOnceWith({ dp: 1, nonce: NONCE, type: "hello" }, ORIGIN);
    iframe.dispatchEvent(new Event("load"));
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("does not greet the empty document an iframe starts with, which has this page's origin", () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    Object.defineProperty(iframe.contentWindow!, "origin", { value: window.origin, configurable: true });
    const posted = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => undefined);
    parents.push(createCaptureParent({ iframe, origin: ORIGIN, nonce: NONCE, onMessage: () => undefined }));
    iframe.dispatchEvent(new Event("load"));
    expect(posted).not.toHaveBeenCalled();
  });

  it("sends each message in the envelope", () => {
    const { parent, posted } = opened();
    parent.send({ type: "pick-start" });
    expect(posted).toHaveBeenLastCalledWith({ dp: 1, nonce: NONCE, type: "pick-start" }, ORIGIN);
  });

  it("passes on what the frame says", () => {
    const { received, fromFrame } = opened();
    fromFrame({ type: "ready", slots: [], documentHeight: 640, title: "Hero" });
    fromFrame({ type: "pick-cancelled" });
    expect(received).toEqual([{ type: "ready", slots: [], documentHeight: 640, title: "Hero" }, { type: "pick-cancelled" }]);
  });

  it("ignores a message from another origin, another window, with another nonce or of no known shape", () => {
    const { received, fromFrame } = opened();
    const other = document.body.appendChild(document.createElement("iframe")).contentWindow!;
    fromFrame({ type: "pick-cancelled" }, { origin: "http://localhost:5174" });
    fromFrame({ type: "pick-cancelled" }, { source: other });
    fromFrame({ type: "pick-cancelled" }, { source: null });
    fromFrame({ type: "pick-cancelled" }, { nonce: "guess" });
    fromFrame({ type: "resized", documentHeight: "tall" });
    fromFrame({ type: "navigate", url: "https://evil.example" });
    expect(received).toEqual([]);
  });

  it("resolves a capture with the PNG the frame answers with", async () => {
    const { parent, posted, fromFrame } = opened();
    const outcome = parent.capture("#save");
    const request = posted.mock.lastCall![0] as { requestId: string };
    expect(request).toEqual({ dp: 1, nonce: NONCE, type: "capture", requestId: request.requestId, selector: "#save" });
    fromFrame({ type: "captured", requestId: request.requestId, pngBase64: "AQID", reason: null });
    const result = await outcome;
    expect("png" in result && [result.png.type, result.png.size]).toEqual(["image/png", 3]);
  });

  it("resolves a capture with the frame's reason, each request by its own id", async () => {
    const { parent, posted, fromFrame } = opened();
    const first = parent.capture(null);
    const firstId = (posted.mock.lastCall![0] as { requestId: string }).requestId;
    const second = parent.capture(null);
    const secondId = (posted.mock.lastCall![0] as { requestId: string }).requestId;
    expect(secondId).not.toBe(firstId);
    fromFrame({ type: "captured", requestId: secondId, pngBase64: null, reason: "No element is picked." });
    fromFrame({ type: "captured", requestId: firstId, pngBase64: "not base64!", reason: null });
    expect(await second).toEqual({ reason: "No element is picked." });
    expect(await first).toEqual({ reason: "The frame sent an image that could not be read" });
  });

  it("gives up on a capture the frame does not answer in time", async () => {
    vi.useFakeTimers();
    const { parent } = opened();
    const outcome = parent.capture(null, 2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await outcome).toEqual({ reason: "The frame did not answer within 2 seconds" });
  });

  it("settles waiting captures and goes quiet when disposed", async () => {
    const { parent, posted, received, fromFrame } = opened();
    const outcome = parent.capture(null);
    parent.dispose();
    expect(await outcome).toEqual({ reason: "The frame is closed" });
    expect(await parent.capture(null)).toEqual({ reason: "The frame is closed" });
    const calls = posted.mock.calls.length;
    parent.send({ type: "pick-stop" });
    fromFrame({ type: "pick-cancelled" });
    expect(posted).toHaveBeenCalledTimes(calls);
    expect(received).toEqual([]);
  });
});
