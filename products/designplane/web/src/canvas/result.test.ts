import { describe, expect, it } from "vitest";
import { thread } from "./fixtures";
import { canvasUndoMessage, hasCanvasResult } from "./result";

const ANCHOR = {
  pageUrl: null, target: null, activeVariants: {}, viewportWidth: 1440,
  surface: { frameId: "landing/hero" },
};
const RESULT = { restored: [], skipped: [], ambiguous: [], undone: false, wholeFolder: false, needsConfirmation: null } as const;

describe("canvas result", () => {
  it("offers review for a finished change on a frame", () => {
    expect(hasCanvasResult(thread("thread-change", { anchor: ANCHOR, lastTurnId: "turn-change", lastTurnChanged: true }), undefined)).toBe(true);
    expect(hasCanvasResult(thread("thread-kept", { anchor: ANCHOR, lastTurnId: "turn-change", status: "done" }), undefined)).toBe(false);
    expect(hasCanvasResult(thread("thread-unchanged", { anchor: ANCHOR, lastTurnId: "turn-change", lastTurnChanged: false }), undefined)).toBe(false);
    expect(hasCanvasResult(thread("thread-unanchored", { lastTurnId: "turn-change" }), undefined)).toBe(false);
  });

  it("distinguishes a completed undo from files left alone or waiting for confirmation", () => {
    expect(canvasUndoMessage({ ...RESULT, skipped: ["hero.svelte"] })).toBe("No files were undone. 1 file changed again and was left alone.");
    expect(canvasUndoMessage({ ...RESULT, restored: ["hero.svelte"], ambiguous: ["nav.svelte"] })).toBe("Undid 1 file. 1 file may hold changes that are not the agent's.");
    expect(canvasUndoMessage({ ...RESULT, undone: true })).toBe("The files were already as they were before the turn.");
    expect(canvasUndoMessage({ ...RESULT, needsConfirmation: "whole-folder" })).toBe("This turn needs confirmation in chat. No files were undone.");
  });
});
