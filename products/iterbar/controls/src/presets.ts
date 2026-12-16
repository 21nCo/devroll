import { frozenJsonCopy, type JsonValue } from "./json.js";

/**
 * Where the page finds the project's controls config. The `@iterbar/vite` client module sets it from the plugin's
 * `controls` option before the bar mounts; {@link setDevControlsConfig} sets it by hand.
 */
export const DEV_CONTROLS_CONFIG_KEY = Symbol.for("iterbar.controls.config.v1");

/** One step of a preset: runs `control` with `input`, as `run(control, input)` does. */
export interface DevControlPresetStep {
  readonly control: string;
  readonly input?: JsonValue;
}

/** A named scenario: steps that run in order. */
export interface DevControlPreset {
  readonly id: string;
  readonly label: string;
  readonly steps: readonly DevControlPresetStep[];
}

/** The project's controls config: presets, the order of groups, and the Dev sheet's shortcut. */
export interface DevControlsConfig {
  readonly presets: readonly DevControlPreset[];
  /** Groups listed first, in this order; other groups follow in the order they were registered. */
  readonly groups: readonly string[];
  /** The key combination that opens the Dev sheet, such as `Mod+Shift+D`; `null` when the project sets none. */
  readonly shortcut: string | null;
}

/** What a step that stopped a preset reports. */
export interface DevControlPresetStop {
  /** The step's position in the preset, from 0. */
  readonly index: number;
  readonly control: string;
  /** Why it stopped: the error the run was refused with, or the error its handler threw. */
  readonly error: string;
  /** The refusal's code (`unknown_control`, `invalid_option`, ...); absent when the handler threw. */
  readonly code?: string;
}

/** The outcome of a preset run. */
export interface DevControlPresetRun<Run = unknown> {
  readonly preset: string;
  /** True when every step ran and none failed. */
  readonly ok: boolean;
  /** The action log entries of the steps that ran, in order, the failed one included. */
  readonly runs: readonly Run[];
  /** The step that stopped the preset; absent when `ok`. */
  readonly stoppedAt?: DevControlPresetStop;
}

const EMPTY_CONFIG: DevControlsConfig = Object.freeze({ presets: Object.freeze([]), groups: Object.freeze([]), shortcut: null });

/** Each raw config read from the page, with its checked copy, so the same object is checked once. */
const checked = new WeakMap<object, DevControlsConfig>();

/**
 * Checks the shape of a controls config and returns a frozen copy. `@iterbar/vite` checks the config fully when the
 * plugin is created; this check keeps a malformed hand-set config from breaking the page. Throws a TypeError.
 */
export function normalizeDevControlsConfig(raw: unknown): DevControlsConfig {
  const problem = (message: string): never => {
    throw new TypeError(`Iterbar controls config: ${message}`);
  };
  if (raw === undefined || raw === null) return EMPTY_CONFIG;
  if (typeof raw !== "object" || Array.isArray(raw)) return problem("it must be an object");
  const { presets = [], groups = [], shortcut = null } = raw as Record<string, unknown>;
  if (!Array.isArray(presets)) return problem("presets must be an array");
  // One snapshot of the groups is checked and kept. Array.from visits every position, so a hole is refused.
  const groupNames = Array.isArray(groups) ? Array.from(groups as unknown[]) : null;
  if (!groupNames || !groupNames.every((group) => typeof group === "string")) return problem("groups must be an array of strings");
  if (shortcut !== null && typeof shortcut !== "string") return problem("shortcut must be a string");
  const ids = new Set<string>();
  const copies = Array.from(presets as unknown[], (preset, index): DevControlPreset => {
    const { id, label, steps } = (typeof preset === "object" && preset !== null ? preset : {}) as Record<string, unknown>;
    if (typeof id !== "string" || !id) return problem(`presets[${index}] needs an id`);
    if (ids.has(id)) return problem(`preset "${id}" is listed twice`);
    ids.add(id);
    if (typeof label !== "string" || !label) return problem(`preset "${id}" needs a label`);
    if (!Array.isArray(steps)) return problem(`preset "${id}" needs a steps array`);
    const stepCopies = Array.from(steps as unknown[], (step, stepIndex): DevControlPresetStep => {
      const { control, input } = (typeof step === "object" && step !== null ? step : {}) as Record<string, unknown>;
      if (typeof control !== "string" || !control) return problem(`preset "${id}" step ${stepIndex} needs a control`);
      if (input === undefined) return Object.freeze({ control });
      const json = frozenJsonCopy(input);
      if (json === undefined) return problem(`preset "${id}" step ${stepIndex} has input that is not JSON`);
      return Object.freeze({ control, input: json });
    });
    return Object.freeze({ id, label, steps: Object.freeze(stepCopies) });
  });
  return Object.freeze({
    presets: Object.freeze(copies),
    groups: Object.freeze([...new Set(groupNames as string[])]),
    shortcut: shortcut as string | null,
  });
}

/**
 * The project's controls config on this page: the one the Vite plugin set, or {@link setDevControlsConfig} set.
 * A page without one has no presets, no group order and no shortcut. A malformed config is reported once on the
 * console and read as empty.
 */
export function getDevControlsConfig(): DevControlsConfig {
  const raw = (globalThis as Record<symbol, unknown>)[DEV_CONTROLS_CONFIG_KEY];
  if (raw === undefined || raw === null) return EMPTY_CONFIG;
  if (typeof raw !== "object") return ignored(raw, new TypeError("Iterbar controls config: it must be an object"));
  const known = checked.get(raw);
  if (known) return known;
  let config: DevControlsConfig;
  try {
    config = normalizeDevControlsConfig(raw);
  } catch (error) {
    config = ignored(raw, error);
  }
  checked.set(raw, config);
  return config;
}

/** Malformed primitive configs already reported, so each one is reported once (at most this many are tracked). */
const reportedPrimitives = new Set<unknown>();
const MAX_REPORTED_PRIMITIVES = 100;

function ignored(raw: unknown, error: unknown): DevControlsConfig {
  if (typeof raw === "object" || !reportedPrimitives.has(raw)) {
    console.error("Iterbar: the dev controls config is ignored:", error);
    if (typeof raw !== "object" && reportedPrimitives.size < MAX_REPORTED_PRIMITIVES) reportedPrimitives.add(raw);
  }
  return EMPTY_CONFIG;
}

/**
 * Sets the page's controls config, for a page the Vite plugin does not serve. Throws a TypeError, leaving the
 * current config, for a malformed one.
 */
export function setDevControlsConfig(config: {
  readonly presets?: readonly DevControlPreset[];
  readonly groups?: readonly string[];
  readonly shortcut?: string | null;
}): void {
  const copy = normalizeDevControlsConfig(config);
  checked.set(copy, copy);
  Object.defineProperty(globalThis, DEV_CONTROLS_CONFIG_KEY, { value: copy, configurable: true, writable: true, enumerable: false });
}

/** Groups in display order: the listed groups that have controls, then the others in the order they first appear. */
export function orderGroups(registered: readonly string[], listed: readonly string[]): string[] {
  const present = new Set(registered);
  const first = listed.filter((group) => present.has(group));
  const placed = new Set(first);
  return [...first, ...[...present].filter((group) => !placed.has(group))];
}

/** What a step's run settles with, as `run(id, input)` gives it. */
interface StepRun {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Runs a preset's steps in order, each once the previous one has finished, and stops at the first step that is
 * refused (an unknown control, an option it does not declare) or whose handler throws. Never rejects.
 */
export async function runPresetSteps<Run extends StepRun>(
  preset: DevControlPreset,
  run: (control: string, input?: JsonValue) => Promise<Run>,
): Promise<DevControlPresetRun<Run>> {
  const runs: Run[] = [];
  for (const [index, step] of preset.steps.entries()) {
    let entry: Run;
    try {
      entry = await run(step.control, step.input);
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
      const stoppedAt: DevControlPresetStop = code === undefined
        ? { index, control: step.control, error: messageOf(error) }
        : { index, control: step.control, error: messageOf(error), code };
      return Object.freeze({ preset: preset.id, ok: false, runs: Object.freeze(runs), stoppedAt: Object.freeze(stoppedAt) });
    }
    runs.push(entry);
    if (!entry.ok) {
      const stoppedAt = Object.freeze({ index, control: step.control, error: entry.error ?? "The control's handler failed" });
      return Object.freeze({ preset: preset.id, ok: false, runs: Object.freeze(runs), stoppedAt });
    }
  }
  return Object.freeze({ preset: preset.id, ok: true, runs: Object.freeze(runs) });
}

function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? error.message || error.name : String(error);
  } catch {
    return "Unknown error";
  }
}
