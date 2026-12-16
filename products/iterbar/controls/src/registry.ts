import { PAGE_API_GLOBAL } from "@iterbar/core";
import { getVariantsRegistry } from "@iterbar/variants";
import { getDevClock, resolveDevClockTime, type DevClock, type DevClockState } from "./clock.js";
import { frozenJsonCopy, type JsonValue } from "./json.js";
import {
  getDevControlsConfig, orderGroups, runPresetSteps, type DevControlPreset, type DevControlPresetRun, type DevControlsConfig,
} from "./presets.js";

/** The control kinds this version supports. */
export const DEV_CONTROL_KINDS = ["action", "select", "toggle", "value", "time"] as const;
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

interface DevControlDefinitionBase {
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
  | TimeControlDefinition;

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

export type DevControlHandler = ActionHandler | SelectHandler | ToggleHandler | ValueSource | TimeHandler;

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
  readonly state: JsonValue;
}

/** One entry of the action log. */
export interface DevControlRun {
  /** Increases by one with each run on the page. */
  readonly seq: number;
  readonly id: string;
  /** The value the handler was called with: the run's input, or for a toggle run without input the flipped setting. */
  readonly input?: JsonValue;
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
  /** The dev clock time controls move; defaults to the page's shared one ({@link getDevClock}). */
  readonly clock?: DevClock;
  /** Where presets, group order and the shortcut are read from; defaults to the page's config ({@link getDevControlsConfig}). */
  readonly config?: () => DevControlsConfig;
}

interface ValidDefinition {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: DevControlKind;
  readonly options?: readonly DevControlOption[];
  readonly presets?: readonly TimePreset[];
  readonly initial: JsonValue;
}

interface ControlRecord {
  readonly definition: ValidDefinition;
  readonly handler: DevControlHandler;
  state: JsonValue;
  stop?: () => void;
}

/** Most unregistered controls whose last state is remembered for when the same id registers again. */
const MAX_REMEMBERED_STATES = MAX_DEV_CONTROLS;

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
  if (kind !== "select" && kind !== "time" && raw.options !== undefined) return invalid("options are only for select and time controls");
  if (kind !== "select" && kind !== "toggle" && raw.initial !== undefined) {
    return invalid("initial is only for select and toggle controls");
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
  if (kind === "toggle") {
    const initial = raw.initial ?? false;
    if (typeof initial !== "boolean") return invalid("initial must be a boolean");
    return { ...base, initial };
  }
  return { ...base, initial: null };
}

/**
 * The dev controls registered on one page. Controls are kept by id: registering an id again replaces the earlier
 * registration (as a hot update does), keeping a select's or toggle's state when it is still valid. Handlers stay in
 * the page; only definitions, states and the action log leave it.
 */
export class DevControlsRegistry {
  readonly #controls = new Map<string, ControlRecord>();
  readonly #listeners = new Set<(snapshot: DevControlsSnapshot) => void>();
  readonly #now: () => number;
  #clock: DevClock | undefined;
  #clockWatchers = 0;
  /** The clock state a clock-change snapshot is built from, while it is being built. */
  #clockState: DevClockState | undefined;
  #stopClockWatch: (() => void) | undefined;
  readonly #config: () => DevControlsConfig;
  /** The last kind and state of unregistered controls, so a hot update that unregisters before registering keeps them. */
  readonly #remembered = new Map<string, { kind: DevControlKind; state: JsonValue }>();
  #log: DevControlRun[] = [];
  #seq = 0;
  /**
   * Per id, settles when the select or toggle runs queued so far have finished; they run one at a time, across
   * replacements of the control.
   */
  readonly #queues = new Map<string, Promise<unknown>>();
  /** Snapshots waiting to be delivered, one per change, in order. */
  readonly #pending: DevControlsSnapshot[] = [];
  #notifying = false;

  /** The `window.__ITERBAR__.controls` object for this registry; see {@link installControlsApi}. */
  readonly api: DevControlsApi;

  constructor(options: DevControlsRegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#clock = options.clock;
    this.#config = options.config ?? getDevControlsConfig;
    this.api = Object.freeze({
      list: () => this.list(),
      run: (id: string, input?: JsonValue) => this.run(id, input),
      state: (id: string) => this.state(id),
      log: () => this.log(),
      subscribe: (listener: (snapshot: DevControlsSnapshot) => void) => this.subscribe(listener),
      presets: () => this.presets(),
      runPreset: (id: string) => this.runPreset(id),
      groups: () => this.groups(),
      shortcut: () => this.#config().shortcut,
    });
  }

  /**
   * Registers a control and returns its unregister function, which removes this registration only: once the id has
   * been registered again, the earlier registration's function does nothing. Throws `invalid_definition` for an
   * invalid definition or a handler that is not a function, and `too_many_controls` past {@link MAX_DEV_CONTROLS}.
   */
  register(definition: ActionControlDefinition, handler: ActionHandler): () => void;
  register(definition: SelectControlDefinition, handler: SelectHandler): () => void;
  register(definition: ToggleControlDefinition, handler: ToggleHandler): () => void;
  register(definition: ValueControlDefinition, source: ValueSource): () => void;
  register(definition: TimeControlDefinition, handler?: TimeHandler): () => void;
  register(definition: DevControlDefinition, handler: DevControlHandler): () => void;
  register(definition: DevControlDefinition, handler?: DevControlHandler): () => void {
    const valid = validateDevControlDefinition(definition);
    if (valid.kind === "time" && handler === undefined) handler = () => {};
    if (typeof handler !== "function") {
      throw new DevControlError("invalid_definition", `Iterbar dev control "${valid.id}": the handler must be a function`);
    }
    const previous = this.#controls.get(valid.id);
    if (!previous && this.#controls.size >= MAX_DEV_CONTROLS) {
      throw new DevControlError("too_many_controls", `Iterbar dev controls: a page may register at most ${MAX_DEV_CONTROLS} controls`);
    }
    const earlier = previous ?? this.#remembered.get(valid.id);
    this.#remembered.delete(valid.id);
    const record: ControlRecord = {
      definition: valid, handler, state: keptState(earlier, valid),
    };
    // The new registration is current before the old one's source is stopped, so anything the stop does (an emit,
    // another registration of this id) sees it.
    this.#controls.set(valid.id, record);
    if (previous) this.#stop(previous);
    if (valid.kind === "value" && this.#controls.get(valid.id) === record) this.#start(record, handler as ValueSource);
    if (valid.kind === "time" && this.#controls.get(valid.id) === record) record.stop = this.#watchClock();
    this.#notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.#controls.get(valid.id) !== record) return;
      this.#controls.delete(valid.id);
      this.#remember(record);
      this.#stop(record);
      this.#notify();
    };
  }

  list(): DevControlInfo[] {
    // Every time control in one listing shows the same instant of the clock.
    const outer = this.#clockState;
    if (outer === undefined && this.#clockWatchers > 0) this.#clockState = this.#devClock().state();
    try {
      return [...this.#controls.values()].map((record) => this.#info(record));
    } finally {
      this.#clockState = outer;
    }
  }

  /** The control's state; it is frozen, so it never changes under the caller. */
  state(id: string): JsonValue {
    return this.#stateOf(this.#record(id));
  }

  log(): DevControlRun[] {
    return [...this.#log];
  }

  async run(id: string, input?: JsonValue): Promise<DevControlRun> {
    const record = this.#record(id);
    const { definition } = record;
    const frozenInput = input === undefined ? undefined : frozenJsonCopy(input);
    if (input !== undefined && frozenInput === undefined) {
      throw new DevControlError("invalid_input", `Iterbar dev control "${id}": input must be JSON`);
    }
    switch (definition.kind) {
      case "value":
        throw new DevControlError("not_runnable", `Iterbar dev control "${id}" is a read-only value and cannot run`);
      case "select":
        if (typeof input !== "string" || !definition.options!.some((option) => option.id === input)) {
          throw new DevControlError(
            "invalid_option",
            `Iterbar dev control "${id}" has no option ${JSON.stringify(frozenInput ?? null)}; `
            + `its options are ${definition.options!.map((option) => option.id).join(", ")}`,
          );
        }
        break;
      case "toggle":
        if (input !== undefined && typeof input !== "boolean") {
          throw new DevControlError("invalid_input", `Iterbar dev control "${id}" takes true, false or no input`);
        }
        break;
      case "action":
        return this.#execute(record, frozenInput);
      case "time": {
        const move = this.#timeMove(id, frozenInput);
        return this.#execute(record, frozenInput, move);
      }
    }
    // Select and toggle runs on one control take turns, so each starts from the state the previous one left: two
    // quick flips of a toggle turn it on and off again, and the state ends at the last run's value.
    // A run waiting for its turn runs on the control registered under the id when the turn comes; if the id was
    // unregistered meanwhile, or now has another kind, it is refused like a run of an unknown control.
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const run = previous.then(() => {
      const current = this.#controls.get(id);
      if (!current || current.definition.kind !== definition.kind
        || (definition.kind === "select" && !current.definition.options!.some((option) => option.id === input))) {
        throw new DevControlError("unknown_control", `Iterbar dev control "${id}" was unregistered or replaced before the run's turn`);
      }
      return this.#execute(current, definition.kind === "toggle" ? (input ?? !current.state) : frozenInput);
    });
    const tail = run.then(() => undefined, () => undefined);
    this.#queues.set(id, tail);
    void tail.then(() => {
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    });
    return run;
  }

  presets(): DevControlPreset[] {
    return [...this.#config().presets];
  }

  async runPreset(id: string): Promise<DevControlPresetRun<DevControlRun>> {
    const preset = this.#config().presets.find((candidate) => candidate.id === id);
    if (!preset) throw new DevControlError("unknown_preset", `No Iterbar dev controls preset ${JSON.stringify(String(id))} is configured`);
    return runPresetSteps(preset, (control, input) => this.run(control, input));
  }

  groups(): string[] {
    return orderGroups([...this.#controls.values()].map((record) => record.definition.group), this.#config().groups);
  }

  subscribe(listener: (snapshot: DevControlsSnapshot) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("subscribe(listener) needs a function");
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** A frozen snapshot, so one subscriber cannot change what the next one sees. */
  getSnapshot(): DevControlsSnapshot {
    return Object.freeze({ controls: Object.freeze(this.list()), log: Object.freeze(this.log()) });
  }

  /** Calls the handler and records the run; never rejects. A time run first moves the clock (`move`) and calls the handler with the new time. */
  async #execute(record: ControlRecord, argument: JsonValue | undefined, move?: () => string): Promise<DevControlRun> {
    const { definition } = record;
    const id = definition.id;
    const time = new Date(this.#now()).toISOString();
    let entry: { -readonly [K in keyof DevControlRun]: DevControlRun[K] } = { seq: 0, id, time, ok: true };
    if (argument !== undefined) entry.input = argument;
    try {
      // The handler gets its own copy: the log keeps the input it was called with, whatever the handler does to it.
      const handlerArgument = move ? move() : thaw(argument);
      const returned: unknown = await (record.handler as (value: JsonValue | undefined) => unknown)(handlerArgument);
      if (definition.kind === "select" || definition.kind === "toggle") this.#commit(definition, argument!);
      const result = returned === undefined ? undefined : frozenJsonCopy(returned);
      if (result !== undefined) entry.result = result;
    } catch (error) {
      entry = { ...entry, ok: false, error: errorMessage(error) };
    }
    entry.seq = ++this.#seq;
    const frozen = Object.freeze(entry);
    this.#log = [...this.#log, frozen].slice(-ACTION_LOG_LIMIT);
    this.#notify();
    return frozen;
  }

  /**
   * Records a select's or toggle's new state after its handler ran. The handler has changed the page even when the
   * control was replaced or unregistered meanwhile (a hot update), so the state goes to the id's current registration,
   * or to its remembered state, when that has the same kind and (for a select) still has the option.
   */
  #commit(definition: ValidDefinition, state: JsonValue): void {
    const current = this.#controls.get(definition.id);
    const target = current ? { kind: current.definition.kind, options: current.definition.options } : undefined;
    if (current && target!.kind === definition.kind && (target!.kind !== "select" || target!.options!.some((option) => option.id === state))) {
      current.state = state;
      return;
    }
    const remembered = current ? undefined : this.#remembered.get(definition.id);
    if (remembered && remembered.kind === definition.kind) remembered.state = state;
  }

  /**
   * Checks a time run's input and returns the function that applies it: no input resets the clock to the real time;
   * a time (a string or milliseconds) sets it; `{ time?, frozen? }` sets the time and freezes or unfreezes it.
   * Throws `invalid_input` without changing anything for any other input.
   */
  #timeMove(id: string, input: JsonValue | undefined): () => string {
    const clock = this.#devClock();
    const invalid = (problem: string): never => {
      throw new DevControlError("invalid_input", `Iterbar dev control "${id}": ${problem}`);
    };
    const readTime = (time: JsonValue): number => {
      if (typeof time !== "string" && typeof time !== "number") return invalid("the time must be a string or milliseconds");
      try {
        return resolveDevClockTime(time, clock.now());
      } catch (error) {
        return invalid(errorMessage(error));
      }
    };
    const done = () => new Date(clock.now()).toISOString();
    if (input === undefined) return () => (clock.reset(), done());
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      const target = readTime(input as JsonValue);
      return () => (clock.setTime(target), done());
    }
    const keys = Object.keys(input);
    if (!keys.length || keys.some((key) => key !== "time" && key !== "frozen")) {
      return invalid("input must be a time, nothing, or { time?, frozen? } with at least one of them");
    }
    const { time, frozen } = input as { time?: JsonValue; frozen?: JsonValue };
    if (frozen !== undefined && typeof frozen !== "boolean") return invalid("frozen must be true or false");
    const target = time === undefined ? undefined : readTime(time);
    return () => (clock.update({ time: target, frozen: frozen as boolean | undefined }), done());
  }

  /**
   * A time control's state is read from the clock, so each clock change, from a run or from the app, is a change to
   * list. The registry listens once while it has time controls; returns the function that releases this control's hold.
   */
  #watchClock(): () => void {
    if (this.#clockWatchers++ === 0) {
      this.#stopClockWatch = this.#devClock().onChange((state) => {
        // The snapshot shows this change's state, even when a listener has already moved the clock on.
        if (!this.#listeners.size) return;
        this.#clockState = state;
        let snapshot: DevControlsSnapshot;
        try {
          snapshot = this.getSnapshot();
        } finally {
          this.#clockState = undefined;
        }
        this.#notify(snapshot);
      });
    }
    return () => {
      if (--this.#clockWatchers > 0) return;
      const stop = this.#stopClockWatch;
      this.#stopClockWatch = undefined;
      stop?.();
    };
  }

  #devClock(): DevClock {
    return this.#clock ??= getDevClock();
  }

  #stateOf(record: ControlRecord): JsonValue {
    if (record.definition.kind !== "time") return record.state;
    const { time, offset, frozen } = this.#clockState ?? this.#devClock().state();
    return Object.freeze({ time: new Date(time).toISOString(), offset, frozen });
  }

  #info(record: ControlRecord): DevControlInfo {
    const { id, label, group, kind, options, presets } = record.definition;
    const state = this.#stateOf(record);
    if (options) return Object.freeze({ id, label, group, kind, options, state });
    if (presets) return Object.freeze({ id, label, group, kind, presets, state });
    return Object.freeze({ id, label, group, kind, state });
  }

  #remember(record: ControlRecord): void {
    this.#remembered.delete(record.definition.id);
    this.#remembered.set(record.definition.id, { kind: record.definition.kind, state: record.state });
    if (this.#remembered.size > MAX_REMEMBERED_STATES) this.#remembered.delete(this.#remembered.keys().next().value!);
  }

  #record(id: string): ControlRecord {
    const record = typeof id === "string" ? this.#controls.get(id) : undefined;
    if (!record) throw new DevControlError("unknown_control", `No Iterbar dev control ${JSON.stringify(String(id))} is registered`);
    return record;
  }

  #start(record: ControlRecord, source: ValueSource): void {
    const emit = (value: JsonValue): void => {
      // A replaced or unregistered control's source may still emit; its values no longer reach anyone.
      if (this.#controls.get(record.definition.id) !== record) return;
      const state = frozenJsonCopy(value);
      if (state === undefined) throw new TypeError(`Iterbar dev control "${record.definition.id}": values must be JSON`);
      record.state = state;
      this.#notify();
    };
    try {
      const stop = source(emit);
      if (typeof stop === "function") {
        if (this.#controls.get(record.definition.id) === record) record.stop = stop;
        else callSafely(stop);
      }
    } catch (error) {
      console.error(`Iterbar dev control "${record.definition.id}": its value source threw`, error);
    }
  }

  #stop(record: ControlRecord): void {
    const stop = record.stop;
    record.stop = undefined;
    if (stop) callSafely(stop);
  }

  #notify(snapshot?: DevControlsSnapshot): void {
    if (!this.#listeners.size) return;
    // One snapshot per change, delivered in order: a change a listener makes is delivered after the current snapshot
    // has reached every listener, so every listener sees every change and never an older snapshot after a newer one.
    this.#pending.push(snapshot ?? this.getSnapshot());
    if (this.#notifying) return;
    this.#notifying = true;
    try {
      for (let snapshot = this.#pending.shift(); snapshot; snapshot = this.#pending.shift()) {
        for (const listener of [...this.#listeners]) {
          try {
            listener(snapshot);
          } catch (error) {
            console.error("Iterbar dev controls: a subscriber threw", error);
          }
        }
      }
    } finally {
      this.#notifying = false;
    }
  }
}

/** Creates a registry that is not installed anywhere; see {@link getDevControlsRegistry} for the page's shared one. */
export function createDevControlsRegistry(options: DevControlsRegistryOptions = {}): DevControlsRegistry {
  return new DevControlsRegistry(options);
}

/**
 * Adds `registry.api` to a page API as its `controls` field. Returns false, and changes nothing, when the page API
 * already has other controls or cannot be extended (a page API from an older `@iterbar/variants`).
 */
export function installControlsApi(registry: DevControlsRegistry, pageApi: object): boolean {
  const holder = pageApi as Record<string, unknown>;
  const existing = holder.controls;
  if (existing === registry.api) return true;
  if (existing !== undefined) {
    console.warn(`Iterbar: window.${PAGE_API_GLOBAL}.controls is already set; the dev controls registry did not replace it.`);
    return false;
  }
  if (!Object.isExtensible(pageApi)) {
    console.warn(`Iterbar: window.${PAGE_API_GLOBAL} cannot be extended; update @iterbar/variants to show dev controls.`);
    return false;
  }
  Object.defineProperty(pageApi, "controls", { value: registry.api, enumerable: true, configurable: true, writable: false });
  return true;
}

const SHARED_REGISTRY = Symbol.for("iterbar.controls.registry.v1");

/**
 * The page's shared registry, created on first use and installed as `window.__ITERBAR__.controls` (the page API of
 * `@iterbar/variants`, which is set up first if the page has no slots). Copies of this package loaded by different
 * bundles share it through a global symbol.
 */
export function getDevControlsRegistry(): DevControlsRegistry {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[SHARED_REGISTRY];
  if (existing instanceof DevControlsRegistry || isRegistryLike(existing)) return existing as DevControlsRegistry;
  const registry = new DevControlsRegistry();
  Object.defineProperty(holder, SHARED_REGISTRY, { value: registry, configurable: true, enumerable: false });
  getVariantsRegistry();
  const pageApi = (globalThis as Record<string, unknown>)[PAGE_API_GLOBAL];
  if (typeof pageApi === "object" && pageApi !== null) installControlsApi(registry, pageApi);
  return registry;
}

/**
 * Registers a dev control on the page's shared registry and returns its unregister function. Call it beside the
 * code the handler drives; under hot module replacement, call the unregister function from `import.meta.hot.dispose`
 * (a select's or toggle's state is kept for the replacement). Without a browser window it registers nothing.
 */
export function registerDevControl(definition: ActionControlDefinition, handler: ActionHandler): () => void;
export function registerDevControl(definition: SelectControlDefinition, handler: SelectHandler): () => void;
export function registerDevControl(definition: ToggleControlDefinition, handler: ToggleHandler): () => void;
export function registerDevControl(definition: ValueControlDefinition, source: ValueSource): () => void;
export function registerDevControl(definition: TimeControlDefinition, handler?: TimeHandler): () => void;
export function registerDevControl(definition: DevControlDefinition, handler: DevControlHandler): () => void;
export function registerDevControl(definition: DevControlDefinition, handler?: DevControlHandler): () => void {
  // On a server (server-side rendering, no window) nothing is registered: no page globals are installed in the server
  // process and no value source starts there. The definition is still checked, so mistakes show up either way.
  if (typeof window === "undefined") {
    validateDevControlDefinition(definition);
    return () => {};
  }
  return getDevControlsRegistry().register(definition, handler as DevControlHandler);
}

function keptState(previous: { kind: DevControlKind; state: JsonValue } | ControlRecord | undefined, definition: ValidDefinition): JsonValue {
  const kind = previous && ("definition" in previous ? previous.definition.kind : previous.kind);
  if (!previous || kind !== definition.kind) return definition.initial;
  switch (definition.kind) {
    case "select":
      return definition.options!.some((option) => option.id === previous.state) ? previous.state : definition.initial;
    case "toggle":
      return previous.state;
    default:
      return definition.initial;
  }
}

/** A mutable copy of a frozen JSON value, for a handler to keep or change. */
function thaw(value: JsonValue | undefined): JsonValue | undefined {
  return value === undefined || value === null || typeof value !== "object" ? value : JSON.parse(JSON.stringify(value)) as JsonValue;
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

function errorMessage(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message || error.name : String(error);
    return typeof message === "string" ? message : "Unknown error";
  } catch {
    return "Unknown error";
  }
}

function callSafely(stop: () => void): void {
  try {
    stop();
  } catch (error) {
    console.error("Iterbar dev controls: stopping a value source threw", error);
  }
}

function isRegistryLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof DevControlsRegistry, unknown>>;
  return typeof candidate.register === "function" && typeof candidate.run === "function"
    && typeof candidate.subscribe === "function" && typeof candidate.api === "object";
}
