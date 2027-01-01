import { describe, expect, it } from "vitest";
import { isTypingTarget, shortcutFor, SHORTCUTS } from "./keyboard";

describe("shortcutFor", () => {
  it("maps the canvas shortcuts", () => {
    expect(shortcutFor({ key: "c", code: "KeyC" })).toBe("comment");
    expect(shortcutFor({ key: "Escape", code: "Escape" })).toBe("escape");
    expect(shortcutFor({ key: "!", code: "Digit1", shiftKey: true })).toBe("fit-all");
    expect(shortcutFor({ key: ")", code: "Digit0", shiftKey: true })).toBe("actual-size");
    expect(shortcutFor({ key: "@", code: "Digit2", shiftKey: true })).toBe("zoom-to-tile");
    expect(shortcutFor({ key: "?", code: "Slash", shiftKey: true })).toBe("help");
    expect(shortcutFor({ key: "+", code: "Equal", shiftKey: true })).toBe("zoom-in");
    expect(shortcutFor({ key: "-", code: "Minus" })).toBe("zoom-out");
  });

  it("reads Shift and a digit by the key's position, whatever the keyboard layout prints", () => {
    expect(shortcutFor({ key: "1", code: "Digit1", shiftKey: true })).toBe("fit-all");
    expect(shortcutFor({ key: "\"", code: "Digit2", shiftKey: true })).toBe("zoom-to-tile");
  });

  it("leaves browser and system combinations alone", () => {
    expect(shortcutFor({ key: "c", code: "KeyC", metaKey: true })).toBeNull();
    expect(shortcutFor({ key: "c", code: "KeyC", ctrlKey: true })).toBeNull();
    expect(shortcutFor({ key: "=", code: "Equal", metaKey: true })).toBeNull();
    expect(shortcutFor({ key: "1", code: "Digit1" })).toBeNull();
    expect(shortcutFor({ key: "x", code: "KeyX" })).toBeNull();
  });

  it("lists every action the handler knows in the shortcuts sheet", () => {
    const listed = new Set(SHORTCUTS.map(({ action }) => action));
    for (const action of ["comment", "escape", "fit-all", "actual-size", "zoom-to-tile", "zoom-in", "zoom-out", "help", "toggle-panel", "new-chat"]) {
      expect(listed.has(action as never)).toBe(true);
    }
  });
});

describe("isTypingTarget", () => {
  it("is true in a text field and false on the canvas", () => {
    const input = document.createElement("input");
    const main = document.createElement("main");
    expect(isTypingTarget({ target: input })).toBe(true);
    expect(isTypingTarget({ target: document.createElement("textarea") })).toBe(true);
    expect(isTypingTarget({ target: main })).toBe(false);
    expect(isTypingTarget({ target: null })).toBe(false);
  });

  it("looks through a shadow root to the element that really has the keyboard", () => {
    const host = document.createElement("devroll-chat");
    const textarea = document.createElement("textarea");
    expect(isTypingTarget({ target: host, composedPath: () => [textarea, host] })).toBe(true);
    expect(isTypingTarget({ target: host, composedPath: () => [host] })).toBe(false);
  });
});
