import { PAGE_API_GLOBAL } from "@iterbar/core";
import { getVariantsRegistry } from "@iterbar/variants";
import { copyJson, isJsonValue, type JsonValue } from "./json.js";

/** The control kinds this version supports. */
export const DEV_CONTROL_KINDS = ["action", "select", "toggle", "value"] as const;
export type DevControlKind = (typeof DEV_CONTROL_KINDS)[number];

/** Most controls one page may register. */
export const MAX_DEV_CONTROLS = 256;
/** Most options one select control may declare. */
export const MAX_SELECT_OPTIONS = 100;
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

export type DevControlDefinition =
  | ActionControlDefinition
  | SelectControlDefinition
  | ToggleControlDefinition
  | ValueControlDefinition;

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

export type DevControlHandler = ActionHandler | SelectHandler | ToggleHandler | ValueSource;

/** How a control is listed: its definition without the handler, and its current state. */
export interface DevControlInfo {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: DevControlKind;
  /** A select control's options; absent for other kinds. */
  readonly options?: readonly DevControlOption[];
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
}

export type DevControlErrorCode =
  | "invalid_definition"
  | "too_many_controls"
  | "unknown_control"
  | "not_runnable"
  | "invalid_option"
  | "invalid_input";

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
}

interface ValidDefinition {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: DevControlKind;
  readonly options?: readonly DevControlOption[];
  readonly initial: JsonValue;
}

interface ControlRecord {
  readonly definition: ValidDefinition;
  readonly handler: DevControlHandler;
  state: JsonValue;
  stop?: () => void;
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
  if (kind !== "select" && raw.options !== undefined) return invalid("options are only for select controls");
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
  #log: DevControlRun[] = [];
  #seq = 0;

  /** The `window.__ITERBAR__.controls` object for this registry; see {@link installControlsApi}. */
  readonly api: DevControlsApi;

  constructor(options: DevControlsRegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.api = Object.freeze({
      list: () => this.list(),
      run: (id: string, input?: JsonValue) => this.run(id, input),
      state: (id: string) => this.state(id),
      log: () => this.log(),
      subscribe: (listener: (snapshot: DevControlsSnapshot) => void) => this.subscribe(listener),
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
  register(definition: DevControlDefinition, handler: DevControlHandler): () => void;
  register(definition: DevControlDefinition, handler: DevControlHandler): () => void {
    const valid = validateDevControlDefinition(definition);
    if (typeof handler !== "function") {
      throw new DevControlError("invalid_definition", `Iterbar dev control "${valid.id}": the handler must be a function`);
    }
    const previous = this.#controls.get(valid.id);
    if (!previous && this.#controls.size >= MAX_DEV_CONTROLS) {
      throw new DevControlError("too_many_controls", `Iterbar dev controls: a page may register at most ${MAX_DEV_CONTROLS} controls`);
    }
    if (previous) this.#stop(previous);
    const record: ControlRecord = { definition: valid, handler, state: keptState(previous, valid) };
    this.#controls.set(valid.id, record);
    if (valid.kind === "value") this.#start(record, handler as ValueSource);
    this.#notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.#controls.get(valid.id) !== record) return;
      this.#controls.delete(valid.id);
      this.#stop(record);
      this.#notify();
    };
  }

  list(): DevControlInfo[] {
    return [...this.#controls.values()].map(info);
  }

  state(id: string): JsonValue {
    return copyJson(this.#record(id).state);
  }

  log(): DevControlRun[] {
    return [...this.#log];
  }

  async run(id: string, input?: JsonValue): Promise<DevControlRun> {
    const record = this.#record(id);
    const { definition } = record;
    if (input !== undefined && !isJsonValue(input)) {
      throw new DevControlError("invalid_input", `Iterbar dev control "${id}": input must be JSON`);
    }
    let argument: JsonValue | undefined;
    switch (definition.kind) {
      case "value":
        throw new DevControlError("not_runnable", `Iterbar dev control "${id}" is a read-only value and cannot run`);
      case "select":
        if (typeof input !== "string" || !definition.options!.some((option) => option.id === input)) {
          throw new DevControlError(
            "invalid_option",
            `Iterbar dev control "${id}" has no option ${JSON.stringify(input ?? null)}; `
            + `its options are ${definition.options!.map((option) => option.id).join(", ")}`,
          );
        }
        argument = input;
        break;
      case "toggle":
        if (input !== undefined && typeof input !== "boolean") {
          throw new DevControlError("invalid_input", `Iterbar dev control "${id}" takes true, false or no input`);
        }
        argument = input ?? !record.state;
        break;
      case "action":
        argument = input === undefined ? undefined : copyJson(input);
        break;
    }
    const time = new Date(this.#now()).toISOString();
    let entry: DevControlRun;
    try {
      const returned: unknown = await (record.handler as (value: JsonValue | undefined) => unknown)(argument);
      if ((definition.kind === "select" || definition.kind === "toggle") && this.#controls.get(id) === record) {
        record.state = argument!;
      }
      entry = { seq: 0, id, time, ok: true };
      if (returned !== undefined && isJsonValue(returned)) entry = { ...entry, result: copyJson(returned) };
    } catch (error) {
      entry = { seq: 0, id, time, ok: false, error: errorMessage(error) };
    }
    if (argument !== undefined) entry = { ...entry, input: argument };
    entry = Object.freeze({ ...entry, seq: ++this.#seq });
    this.#log = [...this.#log, entry].slice(-ACTION_LOG_LIMIT);
    this.#notify();
    return entry;
  }

  subscribe(listener: (snapshot: DevControlsSnapshot) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("subscribe(listener) needs a function");
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getSnapshot(): DevControlsSnapshot {
    return { controls: this.list(), log: this.log() };
  }

  #record(id: string): ControlRecord {
    const record = typeof id === "string" ? this.#controls.get(id) : undefined;
    if (!record) throw new DevControlError("unknown_control", `No Iterbar dev control ${JSON.stringify(String(id))} is registered`);
    return record;
  }

  #start(record: ControlRecord, source: ValueSource): void {
    const emit = (value: JsonValue): void => {
      if (!isJsonValue(value)) throw new TypeError(`Iterbar dev control "${record.definition.id}": values must be JSON`);
      // A replaced or unregistered control's source may still emit; its values no longer reach anyone.
      if (this.#controls.get(record.definition.id) !== record) return;
      record.state = copyJson(value);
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

  #notify(): void {
    if (!this.#listeners.size) return;
    const snapshot = this.getSnapshot();
    for (const listener of [...this.#listeners]) {
      try {
        listener(snapshot);
      } catch (error) {
        console.error("Iterbar dev controls: a subscriber threw", error);
      }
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
 * code the handler drives; under hot module replacement, call the unregister function from `import.meta.hot.dispose`.
 */
export function registerDevControl(definition: ActionControlDefinition, handler: ActionHandler): () => void;
export function registerDevControl(definition: SelectControlDefinition, handler: SelectHandler): () => void;
export function registerDevControl(definition: ToggleControlDefinition, handler: ToggleHandler): () => void;
export function registerDevControl(definition: ValueControlDefinition, source: ValueSource): () => void;
export function registerDevControl(definition: DevControlDefinition, handler: DevControlHandler): () => void;
export function registerDevControl(definition: DevControlDefinition, handler: DevControlHandler): () => void {
  return getDevControlsRegistry().register(definition, handler);
}

function keptState(previous: ControlRecord | undefined, definition: ValidDefinition): JsonValue {
  if (!previous || previous.definition.kind !== definition.kind) return definition.initial;
  switch (definition.kind) {
    case "select":
      return definition.options!.some((option) => option.id === previous.state) ? previous.state : definition.initial;
    case "toggle":
      return previous.state;
    default:
      return definition.initial;
  }
}

function info(record: ControlRecord): DevControlInfo {
  const { id, label, group, kind, options } = record.definition;
  const state = copyJson(record.state);
  return options ? { id, label, group, kind, options, state } : { id, label, group, kind, state };
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_LABEL_LENGTH;
}

function describeId(definition: unknown): string {
  const id = typeof definition === "object" && definition !== null ? (definition as { id?: unknown }).id : undefined;
  return typeof id === "string" && id ? ` "${id.slice(0, 64)}"` : "";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  try {
    return String(error);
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
