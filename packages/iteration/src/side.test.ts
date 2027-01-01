import { describe, expect, it } from "vitest";
import { fakeMessage, fakeThread, NOW } from "./client/test-helpers.js";
import { threadHolder } from "./side.js";

describe("threadHolder", () => {
  const outside = fakeMessage({ author: { kind: "agent", name: "Codex" } });
  const undo = fakeMessage({ author: { kind: "agent", name: null } });
  const readOutside = fakeMessage({ readAt: NOW, readBy: "Codex", deliveryId: "delivery-1" });

  it("looks past daemon lines to the last agent in an older thread", () => {
    expect(threadHolder(fakeThread({ messages: [outside, undo] }), false)).toEqual({ side: "outside", name: "Codex", busy: false });
    expect(threadHolder(fakeThread({ messages: [undo] }), false)).toBeNull();
  });

  it("ignores the old reader and answerer when a thread moves", () => {
    const thread = fakeThread({ recipient: "built-in", messages: [outside, readOutside, undo] });
    expect(threadHolder(thread, false)).toEqual({ side: "built-in", name: null, busy: false });
    expect(threadHolder(thread, true)).toEqual({ side: "built-in", name: null, busy: true });
  });
});
