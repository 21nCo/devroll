/**
 * The `controls` option of the Iterbar Vite plugin: the project's dev controls presets (named scenarios), the order of
 * their groups and the Dev sheet's shortcut. Controls themselves are registered in the page's code
 * (`@iterbar/controls`); this config defines none and holds no handlers, so a preset that names a control the page
 * has not registered fails when it runs, not here.
 */

/** A value that survives `JSON.stringify` and `JSON.parse` unchanged. */
export type ControlsJson = null | boolean | number | string | ControlsJson[] | { [key: string]: ControlsJson };

export interface ControlsPresetStepOption {
  /** The id of the control the step runs. */
  readonly control: string;
  /** The run's input: a select's option id, a toggle's boolean, an action's JSON input. */
  readonly input?: ControlsJson;
}

export interface ControlsPresetOption {
  readonly id: string;
  readonly label: string;
  readonly steps: readonly ControlsPresetStepOption[];
}

export interface ControlsOption {
  /** Named scenarios; each runs its steps in order and stops at the first that fails. */
  readonly presets?: readonly ControlsPresetOption[];
  /** Groups listed first in the Dev sheet, in this order; the others follow in the order they were registered. */
  readonly groups?: readonly string[];
  /** The key combination that opens the Dev sheet: modifiers and one key joined by `+`, such as `Mod+Shift+D`. */
  readonly shortcut?: string;
}

/** The checked config the page gets, with every field present. */
export interface ControlsConfig {
  readonly presets: readonly { readonly id: string; readonly label: string; readonly steps: readonly ControlsPresetStepOption[] }[];
  readonly groups: readonly string[];
  readonly shortcut: string | null;
}

/** Most presets one project may configure. */
export const MAX_PRESETS = 100;
/** Most steps one preset may have. */
export const MAX_PRESET_STEPS = 50;
/** Most groups `groups` may list. */
export const MAX_GROUPS = 256;

/** The control and preset id format of `@iterbar/controls`. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_LABEL_LENGTH = 120;

/** Modifiers in the order a shortcut is written back; `Mod` is Cmd on macOS and Ctrl elsewhere. */
const MODIFIERS = ["Mod", "Ctrl", "Alt", "Shift", "Meta"] as const;
const MODIFIER_ALIASES = new Map<string, (typeof MODIFIERS)[number]>([
  ["mod", "Mod"], ["ctrl", "Ctrl"], ["control", "Ctrl"], ["alt", "Alt"], ["option", "Alt"], ["shift", "Shift"],
  ["meta", "Meta"], ["cmd", "Meta"], ["command", "Meta"],
]);
const NAMED_KEYS = [
  "Escape", "Enter", "Space", "Tab", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
];

/**
 * Checks the plugin's `controls` option and returns the frozen config the page gets. Throws a TypeError naming the
 * first problem: an unknown key, a preset or step without its required fields, a duplicate preset id, input that is
 * not JSON, or a shortcut that is not a key combination.
 */
export function checkControlsOption(option: unknown): ControlsConfig {
  const fail = (path: string, problem: string): never => {
    throw new TypeError(`Iterbar: ${path} ${problem}.`);
  };
  if (!isPlainObject(option)) return fail("controls", "must be an object");
  checkKeys(option, "controls", ["presets", "groups", "shortcut"], fail);
  const { presets = [], groups = [], shortcut } = option;

  if (!Array.isArray(presets)) return fail("controls.presets", "must be an array");
  if (presets.length > MAX_PRESETS) return fail("controls.presets", `may list at most ${MAX_PRESETS} presets`);
  const ids = new Set<string>();
  // Array.from visits every position, so a hole in a sparse array is checked (and refused) like `undefined`.
  const checkedPresets = Array.from(presets as unknown[], (preset, index) => {
    const path = `controls.presets[${index}]`;
    if (!isPlainObject(preset)) return fail(path, "must be an object");
    checkKeys(preset, path, ["id", "label", "steps"], fail);
    const { id, label, steps } = preset;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      return fail(`${path}.id`, "must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a letter or digit");
    }
    if (ids.has(id)) return fail(`${path}.id`, `repeats the preset id "${id}"`);
    ids.add(id);
    if (!isText(label)) return fail(`${path}.label`, `must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`);
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_PRESET_STEPS) {
      return fail(`${path}.steps`, `must list 1 to ${MAX_PRESET_STEPS} steps`);
    }
    const checkedSteps = Array.from(steps as unknown[], (step, stepIndex) => {
      const stepPath = `${path}.steps[${stepIndex}]`;
      if (!isPlainObject(step)) return fail(stepPath, "must be an object");
      checkKeys(step, stepPath, ["control", "input"], fail);
      const { control, input } = step;
      if (control === undefined) return fail(stepPath, "needs a control: the id of the control it runs");
      if (typeof control !== "string" || !ID_PATTERN.test(control)) {
        return fail(`${stepPath}.control`, "must be a control id: 1 to 64 letters, digits, '.', '_', ':' or '-'");
      }
      if (input === undefined) return Object.freeze({ control });
      const copy = jsonCopy(input, new Set());
      if (copy === NOT_JSON) return fail(`${stepPath}.input`, "must be JSON");
      return Object.freeze({ control, input: copy });
    });
    return Object.freeze({ id, label, steps: Object.freeze(checkedSteps) });
  });

  if (!Array.isArray(groups)) return fail("controls.groups", "must be an array of group names");
  if (groups.length > MAX_GROUPS) return fail("controls.groups", `may list at most ${MAX_GROUPS} groups`);
  const seenGroups = new Set<string>();
  for (const [index, group] of Array.from(groups as unknown[]).entries()) {
    if (!isText(group)) return fail(`controls.groups[${index}]`, `must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`);
    if (seenGroups.has(group)) return fail(`controls.groups[${index}]`, `repeats the group "${group}"`);
    seenGroups.add(group);
  }

  return Object.freeze({
    presets: Object.freeze(checkedPresets),
    groups: Object.freeze([...seenGroups]),
    shortcut: shortcut === undefined ? null : checkShortcut(shortcut, fail),
  });
}

/**
 * A shortcut written back in a fixed form (`Mod+Shift+D`): one or more modifiers, at least one of them other than
 * Shift, then one key (a letter, a digit, a punctuation character, F1 to F12, or a named key such as `Escape`).
 */
function checkShortcut(shortcut: unknown, fail: (path: string, problem: string) => never): string {
  const notCombination = (): never => fail(
    "controls.shortcut",
    "must be a key combination: modifiers (Mod, Ctrl, Alt, Shift, Meta) and one key joined by '+', such as \"Mod+Shift+D\"",
  );
  if (typeof shortcut !== "string") return notCombination();
  // A trailing "++" names the plus key itself.
  const parts = shortcut.endsWith("++") ? [...shortcut.slice(0, -2).split("+"), "+"] : shortcut.split("+");
  if (parts.length < 2) return notCombination();
  const key = normalizeKey(parts.pop()!.trim());
  const modifiers = new Set<(typeof MODIFIERS)[number]>();
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES.get(part.trim().toLowerCase());
    if (!modifier || modifiers.has(modifier)) return notCombination();
    modifiers.add(modifier);
  }
  if (key === null || [...modifiers].every((modifier) => modifier === "Shift")) return notCombination();
  return [...MODIFIERS.filter((modifier) => modifiers.has(modifier)), key].join("+");
}

function normalizeKey(key: string): string | null {
  if (/^[A-Za-z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key) || /^[!-/:-@[-`{-~]$/.test(key)) return key;
  const fKey = /^[Ff]([1-9]|1[0-2])$/.exec(key);
  if (fKey) return `F${fKey[1]}`;
  return NAMED_KEYS.find((named) => named.toLowerCase() === key.toLowerCase()) ?? null;
}

function checkKeys(
  value: Record<string, unknown>, path: string, allowed: readonly string[], fail: (path: string, problem: string) => never,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(path, `has an unknown key "${key}"; its keys are ${allowed.join(", ")}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_LABEL_LENGTH;
}

const NOT_JSON = Symbol("not JSON");

/**
 * A copy of `value` when it is JSON: null, booleans, finite numbers, strings, and arrays and plain objects of those,
 * without cycles, holes, symbol keys or accessors. Each property is read once, from its descriptor, so what is checked
 * is what is copied. An own `__proto__` key stays an own key.
 */
function jsonCopy(value: unknown, path: Set<object>): ControlsJson | typeof NOT_JSON {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : NOT_JSON;
  if (typeof value !== "object" || path.has(value)) return NOT_JSON;
  if (!Array.isArray(value) && !isPlainObject(value)) return NOT_JSON;
  if (Object.getOwnPropertySymbols(value).length) return NOT_JSON;
  path.add(value);
  try {
    // An array's positions come from its length, never from reading its items or its iterator.
    const keys = Array.isArray(value) ? Array.from({ length: value.length }, (_item, index) => String(index)) : Object.keys(value);
    const copy: Record<string, ControlsJson> = {};
    const items: ControlsJson[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const item = descriptor && "value" in descriptor ? jsonCopy(descriptor.value, path) : NOT_JSON;
      if (item === NOT_JSON) return NOT_JSON;
      if (Array.isArray(value)) items.push(item);
      else Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true });
    }
    return Array.isArray(value) ? items : copy;
  } finally {
    path.delete(value);
  }
}

/**
 * The statement the client module runs before the bar mounts: it sets the page's controls config where
 * `@iterbar/controls` reads it (its `DEV_CONTROLS_CONFIG_KEY`).
 */
export function controlsConfigStatement(config: ControlsConfig): string {
  // The JSON goes in as a string that JSON.parse reads, not as an object literal, where a `"__proto__"` key would set
  // the prototype instead of a key. `<` is escaped so the module stays safe if it is ever inlined in a <script> element.
  const literal = JSON.stringify(JSON.stringify(config)).replace(/</g, "\\u003c");
  return `Object.defineProperty(globalThis, Symbol.for("iterbar.controls.config.v1"), { value: JSON.parse(${literal}), configurable: true, writable: true });\n`;
}
