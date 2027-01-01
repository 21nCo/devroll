import {
  captureChildMessageSchema, captureParentMessageSchema,
  type CaptureChildMessage as ContractChildMessage, type CaptureParentMessage as ContractParentMessage, type SlotState as ContractSlotState,
} from "@designplane/core";
import {
  envelope, parseChildMessage, parseParentMessage,
  type CaptureChildMessage as BridgeChildMessage, type CaptureParentMessage as BridgeParentMessage, type SlotState as BridgeSlotState,
} from "@devroll/capture";
import { describe, expect, it } from "vitest";

// Compiled, never called: `tsc` fails here when the bridge's own message types and the contract's drift apart.
export const assignable = {
  childToContract: (message: BridgeChildMessage): ContractChildMessage => message,
  childToBridge: (message: ContractChildMessage): BridgeChildMessage => message,
  parentToContract: (message: BridgeParentMessage): ContractParentMessage => message,
  parentToBridge: (message: ContractParentMessage): BridgeParentMessage => message,
  slotToContract: (slot: BridgeSlotState): ContractSlotState => slot,
  slotToBridge: (slot: ContractSlotState): BridgeSlotState => slot,
};

const target = { selector: "#save", textExcerpt: "Save", boundingBox: { x: 1, y: 2, width: 30, height: 12 }, sourceLocation: { path: "src/App.tsx", line: 3, column: 5 } };
const slot: ContractSlotState = { slot: "hero", variants: ["a", "b"], defaultVariant: "a", activeVariant: "b", descriptions: { a: "Plain" } };

const childMessages: ContractChildMessage[] = [
  { type: "ready", slots: [slot], documentHeight: 900, title: "Hero" },
  { type: "resized", documentHeight: 480 },
  { type: "slots", slots: [{ slot: "cta", variants: ["x"], defaultVariant: "x", activeVariant: "x" }] },
  { type: "hover", target },
  { type: "hover", target: null },
  { type: "picked", target: { ...target, sourceLocation: null }, pageUrl: "http://localhost:5173/pricing" },
  { type: "picked", target, pageUrl: "http://localhost:5173/", about: "card" },
  { type: "pick-cancelled" },
  { type: "escape" },
  { type: "captured", requestId: "capture-1", pngBase64: "AQID", reason: null },
  { type: "captured", requestId: "capture-2", pngBase64: null, reason: "No element is picked." },
  { type: "error", message: "boom" },
];
const parentMessages: ContractParentMessage[] = [
  { type: "hello" }, { type: "pick-start" }, { type: "pick-stop" }, { type: "clear-pick" },
  { type: "capture", requestId: "capture-1", selector: null },
  { type: "capture", requestId: "capture-2", selector: "#save" },
];

describe("the capture bridge and the Designplane contract", () => {
  it("agree on every child message", () => {
    for (const message of childMessages) {
      const read = parseChildMessage(envelope("nonce", assignable.childToBridge(message)), "nonce");
      expect(read, message.type).toEqual(message);
      expect(captureChildMessageSchema.parse(read)).toEqual(message);
    }
    expect(new Set(childMessages.map((message) => message.type)).size).toBe(captureChildMessageSchema.options.length);
  });

  it("agree on every parent message", () => {
    for (const message of parentMessages) {
      const read = parseParentMessage(envelope("nonce", assignable.parentToBridge(message)), "nonce");
      expect(read, message.type).toEqual(message);
      expect(captureParentMessageSchema.parse(read)).toEqual(message);
    }
    expect(new Set(parentMessages.map((message) => message.type)).size).toBe(captureParentMessageSchema.options.length);
  });

  it("agree on what is not a message", () => {
    const malformed = { type: "captured", requestId: "capture-1", pngBase64: 5, reason: null };
    expect(captureChildMessageSchema.safeParse(malformed).success).toBe(false);
    expect(parseChildMessage({ dp: 1, nonce: "nonce", ...malformed }, "nonce")).toBeNull();
    expect(captureParentMessageSchema.safeParse({ type: "capture", requestId: "capture-1" }).success).toBe(false);
    expect(parseParentMessage({ dp: 1, nonce: "nonce", type: "capture", requestId: "capture-1" }, "nonce")).toBeNull();
  });
});
