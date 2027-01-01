import { afterEach, expect, it } from "vitest";
import { isTypingTarget, pressedElement, shortcutFor } from "./keyboard";

afterEach(() => document.body.replaceChildren());

function pressIn(html: string, init: KeyboardEventInit): KeyboardEvent {
  const host = document.createElement("div");
  document.body.append(host);
  host.attachShadow({ mode: "open" }).innerHTML = html;
  let heard: KeyboardEvent | null = null;
  let element: Element | null = null;
  const listen = (event: KeyboardEvent) => { heard = event; element = pressedElement(event); };
  window.addEventListener("keydown", listen, { once: true });
  host.shadowRoot!.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, composed: true, ...init }));
  expect(element!.closest("button, [role='menu']")).not.toBeNull();
  return heard!;
}

it("finds a button or menu inside a shadow root", () => {
  const event = pressIn("<div role='menu'><button>Delete</button></div>", { key: "n" });
  expect(event.type).toBe("keydown");
  expect(isTypingTarget(event)).toBe(false);
});

it("takes no shortcut from a key that belongs to an input method", () => {
  expect(shortcutFor({ key: "Escape", isComposing: true })).toBeNull();
  expect(shortcutFor({ key: "Escape" })).toBe("escape");
});
