import { describe, expect, it } from "vitest";
import { envelope, parseChildMessage, parseParentMessage, type CaptureChildMessage, type CaptureParentMessage } from "./messages.js";

const target = { selector: "#save", textExcerpt: "Save", boundingBox: { x: 1, y: 2, width: 3, height: 4 }, sourceLocation: { path: "src/App.tsx", line: 3, column: 5 } };
const slot = { slot: "hero", variants: ["a", "b"], defaultVariant: "a", activeVariant: "b", descriptions: { a: "Plain" } };

describe("bridge messages", () => {
  it("round-trips every child message through its envelope", () => {
    const messages: CaptureChildMessage[] = [
      { type: "ready", slots: [slot], documentHeight: 900, title: "Hero" },
      { type: "resized", documentHeight: 120 },
      { type: "slots", slots: [] },
      { type: "hover", target },
      { type: "hover", target: null },
      { type: "picked", target: { ...target, sourceLocation: null }, pageUrl: "http://localhost:5173/" },
      { type: "pick-cancelled" },
      { type: "escape" },
      { type: "captured", requestId: "capture-1", pngBase64: "AQID", reason: null },
      { type: "captured", requestId: "capture-2", pngBase64: null, reason: "No element is picked." },
      { type: "error", message: "boom" },
    ];
    for (const message of messages) expect(parseChildMessage(envelope("n", message), "n")).toEqual(message);
  });

  it("round-trips every parent message through its envelope", () => {
    const messages: CaptureParentMessage[] = [
      { type: "hello" }, { type: "pick-start" }, { type: "pick-stop" }, { type: "clear-pick" },
      { type: "capture", requestId: "capture-1", selector: null },
      { type: "capture", requestId: "capture-2", selector: "#save" },
    ];
    for (const message of messages) expect(parseParentMessage(envelope("n", message), "n")).toEqual(message);
  });

  it("drops fields a message does not have", () => {
    expect(parseParentMessage({ dp: 1, nonce: "n", type: "hello", extra: true }, "n")).toEqual({ type: "hello" });
  });

  it("refuses another nonce, another version and anything that is not a message", () => {
    for (const data of [
      null, "pick-start", 7, [], { type: "pick-start" }, { dp: 1, type: "pick-start" }, { dp: 1, nonce: "other", type: "pick-start" },
      { dp: 2, nonce: "n", type: "pick-start" }, { dp: 1, nonce: "n" }, { dp: 1, nonce: "n", type: "ready" },
    ]) {
      expect(parseParentMessage(data, "n"), JSON.stringify(data)).toBeNull();
      expect(parseChildMessage(data, "n"), JSON.stringify(data)).toBeNull();
    }
  });

  it("refuses a message of a known type with a field of the wrong shape", () => {
    const child = (fields: object) => parseChildMessage({ dp: 1, nonce: "n", ...fields }, "n");
    expect(child({ type: "ready", slots: [{ ...slot, variants: "a" }], documentHeight: 1, title: "" })).toBeNull();
    expect(child({ type: "ready", slots: [], documentHeight: Number.NaN, title: "" })).toBeNull();
    expect(child({ type: "picked", target: null, pageUrl: "http://localhost:5173/" })).toBeNull();
    expect(child({ type: "hover", target: { ...target, boundingBox: { x: 1 } } })).toBeNull();
    expect(child({ type: "captured", requestId: "capture-1", pngBase64: 5, reason: null })).toBeNull();
    expect(parseParentMessage({ dp: 1, nonce: "n", type: "capture", requestId: "capture-1" }, "n")).toBeNull();
  });
});
