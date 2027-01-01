/** The canvas shortcuts. One table drives both the key handler and the shortcuts sheet. */

export type ShortcutAction = "comment" | "select" | "escape" | "fit-all" | "actual-size" | "zoom-to-tile" | "zoom-in" | "zoom-out" | "help" | "toggle-panel" | "new-chat" | "full-width" | "full-view" | "marks";

export interface ShortcutKey {
  key?: string;
  code?: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}

export const SHORTCUTS: readonly { action: ShortcutAction | "pan" | "zoom" | "turn"; keys: readonly string[]; label: string }[] = [
  { action: "pan", keys: ["Space", "drag"], label: "Pan the canvas (or scroll, or drag empty canvas)" },
  { action: "zoom", keys: ["Ctrl / ⌘", "scroll"], label: "Zoom about the pointer (or pinch)" },
  { action: "zoom-in", keys: ["+"], label: "Zoom in" },
  { action: "zoom-out", keys: ["−"], label: "Zoom out" },
  { action: "fit-all", keys: ["Shift", "1"], label: "Fit every tile" },
  { action: "actual-size", keys: ["Shift", "0"], label: "Zoom to 100%" },
  { action: "zoom-to-tile", keys: ["Shift", "2"], label: "Zoom to the selected tile" },
  { action: "comment", keys: ["C"], label: "Comment on an element" },
  { action: "select", keys: ["S"], label: "Add an element to your message" },
  { action: "full-width", keys: ["F"], label: "Open a page at full width, or a place in the viewer" },
  { action: "turn", keys: ["←", "→"], label: "Go to another place in the viewer" },
  { action: "marks", keys: ["G"], label: "Show or hide the crop and safe areas of the places" },
  { action: "full-view", keys: ["\\"], label: "Toggle full view" },
  { action: "new-chat", keys: ["N"], label: "New chat" },
  { action: "toggle-panel", keys: ["]"], label: "Show or hide the panel" },
  { action: "escape", keys: ["Esc"], label: "Leave the viewer or comment mode, stop using a page" },
  { action: "help", keys: ["?"], label: "Show this list" },
];

/** The arrow keys turn the viewer to the place before or after, unless the control that has the keyboard uses them itself. */
export function viewerTurn(event: Pick<KeyboardEvent, "key" | "target" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { composedPath?: () => EventTarget[] }): 1 | -1 | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || isTypingTarget(event)) return null;
  if (pressedElement(event)?.closest("[role='menu'], [role='listbox'], [role='dialog'], [role='tablist'], [role='separator'], [role='slider'], [aria-expanded='true']")) return null;
  return event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : null;
}

/** The element a key was pressed in, also inside a shadow root such as the chat's. */
export function pressedElement(event: Pick<KeyboardEvent, "target"> & { composedPath?: () => EventTarget[] }): Element | null {
  const first = event.composedPath?.()[0] ?? event.target;
  return first instanceof Element ? first : null;
}

/** True when the event comes from a place where typing belongs to the control, including inside the chat's shadow DOM. */
export function isTypingTarget(event: Pick<KeyboardEvent, "target"> & { composedPath?: () => EventTarget[] }): boolean {
  const first = pressedElement(event);
  if (!first) return false;
  if (first instanceof HTMLElement && first.isContentEditable) return true;
  return first.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='textbox']") !== null;
}

export function shortcutFor(event: ShortcutKey): ShortcutAction | null {
  // The key belongs to an input method that is composing a word.
  if (event.isComposing) return null;
  if (event.key === "Escape") return "escape";
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.shiftKey) {
    if (event.code === "Digit1") return "fit-all";
    if (event.code === "Digit0") return "actual-size";
    if (event.code === "Digit2") return "zoom-to-tile";
  }
  switch (event.key) {
    case "f":
    case "F": return event.shiftKey ? null : "full-width";
    case "g":
    case "G": return event.shiftKey ? null : "marks";
    case "\\": return "full-view";
    case "?": return "help";
    case "+":
    case "=": return "zoom-in";
    case "-":
    case "_": return "zoom-out";
    case "]": return "toggle-panel";
    case "c":
    case "C": return event.shiftKey ? null : "comment";
    case "s":
    case "S": return event.shiftKey ? null : "select";
    case "n":
    case "N": return event.shiftKey ? null : "new-chat";
    default: return null;
  }
}
