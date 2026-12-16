/**
 * The Dev sheet's key combination, from the project's controls config: modifiers and one key joined by `+`, as the
 * `@iterbar/vite` plugin writes it back (`Mod+Shift+D`). `Mod` is Cmd on macOS and Ctrl elsewhere.
 */
export interface DevShortcut {
  /** The combination for `aria-keyshortcuts`, such as `Meta+Shift+D`. */
  readonly aria: string;
  /** The combination as a tooltip shows it, such as `⌘ ⇧ D` or `Ctrl Shift D`. */
  readonly label: string;
  /** Whether a key that went down is this combination, with no other modifier held. */
  matches(event: KeyboardEvent): boolean;
  /** Whether it holds Ctrl or Cmd, so it is never typing and also works in a text field. */
  readonly command: boolean;
}

type Modifier = "ctrl" | "alt" | "shift" | "meta";

const MODIFIER_NAMES: Readonly<Record<string, Modifier | "mod">> = {
  mod: "mod", ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", shift: "shift", meta: "meta", cmd: "meta", command: "meta",
};
const NAMED_KEYS = [
  "Escape", "Enter", "Space", "Tab", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
];
const ORDER: readonly Modifier[] = ["ctrl", "alt", "shift", "meta"];
const ARIA: Readonly<Record<Modifier, string>> = { ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Meta" };
const MAC_LABEL: Readonly<Record<Modifier, string>> = { ctrl: "⌃", alt: "⌥", shift: "⇧", meta: "⌘" };
const LABEL: Readonly<Record<Modifier, string>> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", meta: "Meta" };

/** Whether the bar runs on an Apple platform, where `Mod` is Cmd. */
export function isApplePlatform(): boolean {
  const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? "";
  return /mac|iphone|ipad/iu.test(platform);
}

/**
 * Reads a shortcut from the controls config. Returns `null` for none, and for text that is not a combination of
 * modifiers (at least one of them other than Shift) and one key, so a malformed config only loses the shortcut.
 */
export function parseDevShortcut(text: unknown, apple: boolean): DevShortcut | null {
  if (typeof text !== "string" || !text) return null;
  // A trailing "++" names the plus key itself.
  const parts = text.endsWith("++") ? [...text.slice(0, -2).split("+"), "+"] : text.split("+");
  if (parts.length < 2) return null;
  const key = parts.pop()!.trim();
  const held = new Set<Modifier>();
  for (const part of parts) {
    const lower = part.trim().toLowerCase();
    // Own entries only, so "constructor" or "toString" is not a modifier.
    if (!Object.hasOwn(MODIFIER_NAMES, lower)) return null;
    const name = MODIFIER_NAMES[lower]!;
    const modifier = name === "mod" ? (apple ? "meta" : "ctrl") : name;
    if (held.has(modifier)) return null;
    held.add(modifier);
  }
  if ([...held].every((modifier) => modifier === "shift")) return null;
  const matchKey = keyMatcher(key);
  if (!matchKey) return null;
  const modifiers = ORDER.filter((modifier) => held.has(modifier));
  const keyName = matchKey.name;
  return {
    aria: [...modifiers.map((modifier) => ARIA[modifier]), keyName === "+" ? "Plus" : keyName].join("+"),
    label: [...modifiers.map((modifier) => (apple ? MAC_LABEL : LABEL)[modifier]), keyName].join(" "),
    command: held.has("ctrl") || held.has("meta"),
    matches: (event) => event.ctrlKey === held.has("ctrl") && event.altKey === held.has("alt")
      && event.shiftKey === held.has("shift") && event.metaKey === held.has("meta") && matchKey.test(event),
  };
}

/**
 * How a key is recognised. Letters and digits go by `code`, the key's place on the keyboard, since Alt (Option on
 * macOS) and Shift change the character they type; other keys go by `key`.
 */
function keyMatcher(key: string): { name: string; test: (event: KeyboardEvent) => boolean } | null {
  if (/^[A-Za-z]$/.test(key)) {
    const code = `Key${key.toUpperCase()}`;
    return { name: key.toUpperCase(), test: (event) => event.code === code };
  }
  if (/^[0-9]$/.test(key)) {
    const code = `Digit${key}`;
    return { name: key, test: (event) => event.code === code };
  }
  if (/^[!-/:-@[-`{-~]$/.test(key)) return { name: key, test: (event) => event.key === key };
  const fKey = /^[Ff]([1-9]|1[0-2])$/.exec(key);
  if (fKey) {
    const name = `F${fKey[1]}`;
    return { name, test: (event) => event.key === name };
  }
  const named = NAMED_KEYS.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  if (!named) return null;
  if (named === "Space") return { name: named, test: (event) => event.code === "Space" || event.key === " " };
  return { name: named, test: (event) => event.key === named };
}
