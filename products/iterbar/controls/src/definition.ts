import { resolveDevClockTime, type DevClock } from "./clock.js";
import type { JsonValue } from "./json.js";
import {
  validateDateKind, validateNumberKind, type DateControlDefinition, type DateHandler, type DevControlBounds, type NumberControlDefinition,
  type NumberHandler,
} from "./kinds.js";
import type { DevControlPreset, DevControlPresetRun, DevControlsConfig } from "./presets.js";

export * from "./kinds.js";

/** The control kinds this version supports. */
export const DEV_CONTROL_KINDS = ["action", "select", "toggle", "value", "time", "number", "date"] as const;
export type DevControlKind = (typeof DEV_CONTROL_KINDS)[number];

/** Most controls one page may register. */
export const MAX_DEV_CONTROLS = 256;
/** Most options one select control may declare. */
export const MAX_SELECT_OPTIONS = 100;
/** Most presets one time control may declare. */
export const MAX_TIME_PRESETS = 20;
/** Runs the action log keeps; older ones are dropped first. */
export const ACTION_LOG_LIMIT = 50;
/** The group a control without one is listed in. */
export const DEFAULT_GROUP = "General";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_LABEL_LENGTH = 120;

/** One choice of a select control. `id` is the control's state when the option is chosen. */
export interface DevControlOption {
  readonly id: string;
  readonly label: string;
}

export interface DevControlDefinitionBase {
  /** Unique on the page: letters, digits, `.`, `_`, `:` and `-`, starting with a letter or digit, at most 64 characters. */
  readonly id: string;
  readonly label: string;
  /** The section the control is listed under; {@link DEFAULT_GROUP} when left out. */
  readonly group?: string;
}

/** Runs its handler with the run's input, if any. Its state is always `null`. */
export interface ActionControlDefinition extends DevControlDefinitionBase {
  readonly kind: "action";
}

/** Chooses one of `options`; its state is the chosen option's id, `initial` (default: the first option) until a run. */
export interface SelectControlDefinition extends DevControlDefinitionBase {
  readonly kind: "select";
  readonly options: readonly DevControlOption[];
  readonly initial?: string;
}

/** On or off; its state is the boolean, `initial` (default `false`) until a run. A run without input flips it. */
export interface ToggleControlDefinition extends DevControlDefinitionBase {
  readonly kind: "toggle";
  readonly initial?: boolean;
}

/** A read-only readout of a value source; its state is the value the source last emitted, `null` before that. */
export interface ValueControlDefinition extends DevControlDefinitionBase {
  readonly kind: "value";
}

/** A named time a time control offers, such as `{ label: "Jump to 17:00", time: "17:00" }`. */
export interface TimePreset {
  readonly label: string;
  /** An ISO 8601 date-time or a time of day (`"17:00"`); see {@link DevClock.setTime}. */
  readonly time: string;
}

/**
 * Moves or freezes the page's dev clock; its state is the clock's {@link TimeControlState}. Its presets are the
 * times the bar offers in one click; a run with a preset's `time` moves the clock there.
 */
export interface TimeControlDefinition extends DevControlDefinitionBase {
  readonly kind: "time";
  readonly options?: { readonly presets?: readonly TimePreset[] };
}

/** A time control's state: the dev clock's time as an ISO 8601 timestamp, its offset from the real time and whether it is frozen. */
export interface TimeControlState {
  readonly time: string;
  readonly offset: number;
  readonly frozen: boolean;
}

export type DevControlDefinition =
  | ActionControlDefinition
  | SelectControlDefinition
  | ToggleControlDefinition
  | ValueControlDefinition
  | TimeControlDefinition
  | NumberControlDefinition
  | DateControlDefinition;

/** Runs an action. A JSON return value (or the value a returned promise resolves to) is recorded as the run's result. */
export type ActionHandler = (input: JsonValue | undefined) => unknown;
/** Applies the chosen option. The control's state changes only when it returns (or its promise resolves). */
export type SelectHandler = (option: string) => unknown;
/** Applies the new setting. The control's state changes only when it returns (or its promise resolves). */
export type ToggleHandler = (on: boolean) => unknown;
/**
 * Starts a value source: called once when the control registers, it calls `emit` with each new value (JSON) and may
 * return a function that stops it, called when the control is unregistered or replaced.
 */
export type ValueSource = (emit: (value: JsonValue) => void) => (() => void) | void;

/** Called after a run has moved the dev clock, with the clock's new time as an ISO 8601 timestamp. */
export type TimeHandler = (time: string) => unknown;

export type DevControlHandler = ActionHandler | SelectHandler | ToggleHandler | ValueSource | TimeHandler | NumberHandler | DateHandler;

/** How a control is listed: its definition without the handler, and its current state. */
export interface DevControlInfo {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: DevControlKind;
  /** A select control's options; absent for other kinds. */
  readonly options?: readonly DevControlOption[];
  /** A time control's presets; absent for other kinds. */
  readonly presets?: readonly TimePreset[];
  /** A number or date control's bounds (`min`, `max`, and a number's `step` and `unit`); absent for other kinds. */
  readonly bounds?: DevControlBounds;
  readonly state: JsonValue;
}

/** One entry of the action log. */
export interface DevControlRun {
  /** Increases by one as each run finishes on the page. */
  readonly seq: number;
  /** Increases by one as each handler run starts on the page. Older shared registries omit it. */
  readonly startSeq?: number;
  readonly id: string;
  /** The run's input, or for a toggle run without input the flipped setting. */
  readonly input?: JsonValue;
  /**
   * On a time run, the absolute clock setting the run applied before its handler ran. It is empty when the run left
   * nothing for a replay to repeat as a time (a reset, or a freeze or unfreeze that changed nothing). Absent on other
   * runs, and on time runs made through an older shared clock.
   */
  readonly appliedTime?: { readonly time?: number; readonly frozen?: boolean };
  /**
   * On a time run given a time, that time resolved to milliseconds since the epoch, as the run passed it to the clock
   * (before a clock override could change it). Absent on other runs.
   */
  readonly resolvedTime?: number;
  /**
   * On a failed time run, whether its move changed the clock's setting before the handler ran. It says nothing about
   * changes the handler made itself. Absent on other runs, and on runs from an older registry.
   */
  readonly clockChanged?: boolean;
  /** When the run started, as an ISO 8601 timestamp. */
  readonly time: string;
  readonly ok: boolean;
  /** The handler's JSON return value, when it returned one. */
  readonly result?: JsonValue;
  /** The message of the error the handler threw, when `ok` is false. */
  readonly error?: string;
}

export interface DevControlsSnapshot {
  readonly controls: readonly DevControlInfo[];
  /** The last {@link ACTION_LOG_LIMIT} runs, oldest first. */
  readonly log: readonly DevControlRun[];
}

/** The `window.__ITERBAR__.controls` object: what the bar and the daemon use to list, run and read controls. */
export interface DevControlsApi {
  list(): DevControlInfo[];
  /**
   * Runs a control. Resolves with the run's log entry, including when the handler throws (`ok: false`). Rejects
   * with a {@link DevControlError} without running anything for an unknown id, a kind that cannot run (`value`),
   * an option a select does not declare, or input of the wrong type.
   */
  run(id: string, input?: JsonValue): Promise<DevControlRun>;
  /** A control's current state; throws `unknown_control` for an id that is not registered. */
  state(id: string): JsonValue;
  log(): DevControlRun[];
  /** Calls `listener` with a new snapshot after every change; returns the unsubscribe function. */
  subscribe(listener: (snapshot: DevControlsSnapshot) => void): () => void;
  /** The project's presets, from its controls config. */
  presets(): DevControlPreset[];
  /**
   * Runs a preset's steps in order and stops at the first one that is refused or fails, which the result names.
   * Rejects with `unknown_preset` for an id the config does not list.
   */
  runPreset(id: string): Promise<DevControlPresetRun<DevControlRun>>;
  /** The groups that have controls, in display order: the config's `groups` first, then the rest as registered. */
  groups(): string[];
  /** The key combination the config sets for the Dev sheet, or `null`. */
  shortcut(): string | null;
}

export type DevControlErrorCode =
  | "invalid_definition"
  | "too_many_controls"
  | "unknown_control"
  | "not_runnable"
  | "invalid_option"
  | "invalid_input"
  | "unknown_preset";

export class DevControlError extends Error {
  readonly code: DevControlErrorCode;

  constructor(code: DevControlErrorCode, message: string) {
    super(message);
    this.name = "DevControlError";
    this.code = code;
  }
}

export interface DevControlsRegistryOptions {
  /** The clock run times are read from; defaults to `Date.now`. */
  readonly now?: () => number;
  /** The dev clock time controls move; defaults to the page's shared one (`getDevClock`). */
  readonly clock?: DevClock;
  /** Where presets, group order and the shortcut are read from; defaults to the page's config (`getDevControlsConfig`). */
  readonly config?: () => DevControlsConfig;
}

/** A definition as the registry keeps it, normalised by {@link validateDevControlDefinition}. */
export interface ValidDefinition {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: DevControlKind;
  readonly options?: readonly DevControlOption[];
  readonly presets?: readonly TimePreset[];
  readonly bounds?: DevControlBounds;
  readonly initial: JsonValue;
}

/**
 * Checks a control definition and returns the normalised copy the registry keeps. Throws `invalid_definition` with
 * the first problem found.
 */
export function validateDevControlDefinition(definition: DevControlDefinition): ValidDefinition {
  const invalid = (problem: string): never => {
    throw new DevControlError("invalid_definition", `Iterbar dev control${describeId(definition)}: ${problem}`);
  };
  if (typeof definition !== "object" || definition === null) return invalid("the definition must be an object");
  const { id, label, group, kind } = definition as unknown as Record<string, unknown>;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    return invalid("id must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a letter or digit");
  }
  if (!isText(label)) return invalid(`label must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`);
  if (group !== undefined && !isText(group)) {
    return invalid(`group must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`);
  }
  if (!DEV_CONTROL_KINDS.includes(kind as DevControlKind)) return invalid(`kind must be one of ${DEV_CONTROL_KINDS.join(", ")}`);
  const raw = definition as unknown as Record<string, unknown>;
  if ((kind === "action" || kind === "toggle" || kind === "value") && raw.options !== undefined) {
    return invalid("options are only for select, time, number and date controls");
  }
  if ((kind === "action" || kind === "value" || kind === "time") && raw.initial !== undefined) {
    return invalid("initial is only for select, toggle, number and date controls");
  }
  const base = { id, label, group: (group as string | undefined) ?? DEFAULT_GROUP, kind: kind as DevControlKind };
  if (kind === "select") {
    const options = raw.options;
    if (!Array.isArray(options) || options.length === 0 || options.length > MAX_SELECT_OPTIONS) {
      return invalid(`options must list 1 to ${MAX_SELECT_OPTIONS} options`);
    }
    const seen = new Set<string>();
    const copies: DevControlOption[] = [];
    for (const option of options as unknown[]) {
      const { id: optionId, label: optionLabel } = (typeof option === "object" && option !== null ? option : {}) as Record<string, unknown>;
      if (typeof optionId !== "string" || !ID_PATTERN.test(optionId)) {
        return invalid("each option id must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a letter or digit");
      }
      if (seen.has(optionId)) return invalid(`option "${optionId}" is declared twice`);
      if (!isText(optionLabel)) return invalid(`option "${optionId}" needs a non-empty label of at most ${MAX_LABEL_LENGTH} characters`);
      seen.add(optionId);
      copies.push(Object.freeze({ id: optionId, label: optionLabel }));
    }
    const initial = raw.initial ?? copies[0]!.id;
    if (typeof initial !== "string" || !seen.has(initial)) return invalid("initial must be the id of one of its options");
    return { ...base, options: Object.freeze(copies), initial };
  }
  if (kind === "time") {
    const options = raw.options === undefined ? {} : raw.options;
    if (typeof options !== "object" || options === null || Array.isArray(options)
      || Object.keys(options).some((key) => key !== "presets")) {
      return invalid("options must be an object with only presets");
    }
    const given = (options as { presets?: unknown }).presets;
    const presets = given === undefined ? [] : given;
    if (!Array.isArray(presets) || presets.length > MAX_TIME_PRESETS) return invalid(`presets must list at most ${MAX_TIME_PRESETS} presets`);
    const copies: TimePreset[] = [];
    for (const preset of presets as unknown[]) {
      const { label: presetLabel, time } = (typeof preset === "object" && preset !== null ? preset : {}) as Record<string, unknown>;
      if (!isText(presetLabel)) return invalid(`each preset needs a non-empty label of at most ${MAX_LABEL_LENGTH} characters`);
      if (typeof time !== "string" || !isReadableTime(time)) {
        return invalid(`preset "${presetLabel}" needs a time: an ISO 8601 date-time or "HH:MM"`);
      }
      copies.push(Object.freeze({ label: presetLabel, time }));
    }
    return { ...base, presets: Object.freeze(copies), initial: null };
  }
  if (kind === "number") return { ...base, ...validateNumberKind(raw.options, raw.initial, invalid) };
  if (kind === "date") return { ...base, ...validateDateKind(raw.options, raw.initial, invalid) };
  if (kind === "toggle") {
    const initial = raw.initial ?? false;
    if (typeof initial !== "boolean") return invalid("initial must be a boolean");
    return { ...base, initial };
  }
  return { ...base, initial: null };
}

function isReadableTime(time: string): boolean {
  try {
    resolveDevClockTime(time, 0);
    return true;
  } catch {
    return false;
  }
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_LABEL_LENGTH;
}

function describeId(definition: unknown): string {
  const id = typeof definition === "object" && definition !== null ? (definition as { id?: unknown }).id : undefined;
  return typeof id === "string" && id ? ` "${id.slice(0, 64)}"` : "";
}
