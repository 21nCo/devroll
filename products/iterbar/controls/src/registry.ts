import { PAGE_API_GLOBAL } from "@iterbar/core";
import { getVariantsRegistry } from "@iterbar/variants";
import { APPLY_CONTROL_TIME, getDevClock, resolveDevClockTime, type DevClock, type DevClockState } from "./clock.js";
import {
  ACTION_LOG_LIMIT, dateProblem, DevControlError, MAX_DEV_CONTROLS, numberProblem, validateDevControlDefinition,
  type ActionControlDefinition, type ActionHandler, type DateControlDefinition, type DateHandler, type DevControlDefinition, type DevControlHandler, type DevControlInfo, type DevControlKind, type DevControlRun, type DevControlsApi,
  type DevControlsRegistryOptions, type DevControlsSnapshot, type NumberControlDefinition, type NumberHandler, type SelectControlDefinition, type SelectHandler,
  type TimeControlDefinition, type TimeHandler, type ToggleControlDefinition, type ToggleHandler, type ValidDefinition,
  type ValueControlDefinition, type ValueSource,
} from "./definition.js";
import { frozenJsonCopy, type JsonValue } from "./json.js";
import {
  getDevControlsConfig, orderGroups, runPresetSteps, type DevControlPreset, type DevControlPresetRun, type DevControlsConfig,
} from "./presets.js";

export * from "./definition.js";

/**
 * The fixed string that marks the registry in built code. `iterbar check` fails a production build whose output contains
 * it, so it is used where no bundler can drop it while the registry is reachable: it names every registry (its
 * `Symbol.toStringTag`) and the page's shared one (its global symbol). The production module (`production.ts`) never
 * contains it.
 */
export const DEV_CONTROLS_REGISTRY_MARKER = "iterbar.controls.registry.v1";

interface ControlRecord {
  readonly definition: ValidDefinition;
  readonly handler: DevControlHandler;
  state: JsonValue;
  stop?: () => void;
}

/** Most unregistered controls whose last state is remembered for when the same id registers again. */
const MAX_REMEMBERED_STATES = MAX_DEV_CONTROLS;

/** A checked time run: the absolute time it passes the clock (absent for a reset or a freeze alone) and the move. */
type TimeMove = { readonly time?: number; readonly move: () => DevControlRun["appliedTime"] | undefined };
type StartedRun = DevControlRun & { readonly startSeq: number };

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
  #startSeq = 0;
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

  get [Symbol.toStringTag](): string {
    return DEV_CONTROLS_REGISTRY_MARKER;
  }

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
  register(definition: NumberControlDefinition, handler: NumberHandler): () => void;
  register(definition: DateControlDefinition, handler: DateHandler): () => void;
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

  /**
   * Sets a select's or toggle's state immediately, without invoking its handler or adding a run to the log.
   * Subscribers receive one snapshot per change. A toggle needs an explicit boolean.
   */
  setState(id: string, value: JsonValue): void {
    const record = this.#record(id);
    const { definition } = record;
    const state = checkedInput(id, value);
    if (definition.kind === "select") {
      assertSelectOption(definition, state);
    } else if (definition.kind !== "toggle") {
      throw new DevControlError("invalid_input", `Iterbar dev control "${id}": only select and toggle states can be set directly`);
    } else if (typeof state !== "boolean") {
      throw new DevControlError("invalid_input", `Iterbar dev control "${id}" takes true or false when setting state`);
    }
    if (record.state === state) return;
    record.state = state;
    this.#notify();
  }

  log(): DevControlRun[] {
    return [...this.#log];
  }

  async run(id: string, input?: JsonValue): Promise<DevControlRun> {
    const record = this.#record(id);
    const { definition } = record;
    const frozenInput = checkedInput(id, input);
    switch (definition.kind) {
      case "value":
        throw new DevControlError("not_runnable", `Iterbar dev control "${id}" is a read-only value and cannot run`);
      case "select":
        assertSelectOption(definition, frozenInput);
        break;
      case "toggle":
        if (input !== undefined && typeof input !== "boolean") {
          throw new DevControlError("invalid_input", `Iterbar dev control "${id}" takes true, false or no input`);
        }
        break;
      case "number":
      case "date": {
        const problem = inputProblem(definition, input);
        if (problem) throw new DevControlError("invalid_input", `Iterbar dev control "${id}": the ${definition.kind} ${problem}`);
        break;
      }
      case "action":
        return this.#execute(record, frozenInput);
      case "time": {
        const move = this.#timeMove(id, frozenInput);
        return this.#execute(record, frozenInput, move);
      }
    }
    // Select, toggle, number and date runs on one control take turns, so each starts from the state the previous one left: two
    // quick flips of a toggle turn it on and off again, and the state ends at the last run's value.
    // A run waiting for its turn runs on the control registered under the id when the turn comes; if the id was
    // unregistered meanwhile, or now has another kind, it is refused like a run of an unknown control.
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const run = previous.then(() => {
      const current = this.#controls.get(id);
      if (!current || current.definition.kind !== definition.kind || (definition.kind !== "toggle" && !takes(current.definition, input))) {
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
  async #execute(record: ControlRecord, argument: JsonValue | undefined, move?: TimeMove): Promise<DevControlRun> {
    const { definition } = record;
    const id = definition.id;
    const startSeq = ++this.#startSeq;
    const time = new Date(this.#now()).toISOString();
    let entry: { -readonly [K in keyof StartedRun]: StartedRun[K] } = { seq: 0, startSeq, id, time, ok: true };
    if (argument !== undefined) entry.input = argument;
    let clockChanged = false;
    try {
      // The handler gets its own copy: the log keeps the input it was called with, whatever the handler does to it.
      if (move?.time !== undefined) entry.resolvedTime = move.time;
      if (move) {
        const before = clockSetting(this.#devClock());
        try {
          const applied = move.move();
          if (applied) entry.appliedTime = Object.freeze({ ...applied });
        } finally {
          // Read before the handler runs, so a change is this move's own; a clock override can throw after it made one.
          clockChanged = clockSetting(this.#devClock()) !== before;
        }
      }
      const handlerArgument = move ? new Date(this.#devClock().now()).toISOString() : thaw(argument);
      const returned: unknown = await (record.handler as (value: JsonValue | undefined) => unknown)(handlerArgument);
      if (STATEFUL_KINDS.has(definition.kind)) this.#commit(definition, argument!);
      const result = returned === undefined ? undefined : frozenJsonCopy(returned);
      if (result !== undefined) entry.result = result;
    } catch (error) {
      entry = { ...entry, ok: false, error: errorMessage(error) };
      if (move) entry.clockChanged = clockChanged;
    }
    entry.seq = ++this.#seq;
    const frozen = Object.freeze(entry);
    this.#log = [...this.#log, frozen].slice(-ACTION_LOG_LIMIT);
    this.#notify();
    return frozen;
  }

  /**
   * Records a select's, toggle's, number's or date's new state after its handler ran. The handler has changed the page even when the
   * control was replaced or unregistered meanwhile (a hot update), so the state goes to the id's current registration,
   * or to its remembered state, when that has the same kind and (for a select, number or date) still takes the value.
   */
  #commit(definition: ValidDefinition, state: JsonValue): void {
    const current = this.#controls.get(definition.id);
    if (current && current.definition.kind === definition.kind && (definition.kind === "toggle" || takes(current.definition, state))) {
      current.state = state;
      return;
    }
    // A remembered state is checked against the definition that registers next (see keptState).
    const remembered = current ? undefined : this.#remembered.get(definition.id);
    if (remembered && remembered.kind === definition.kind) remembered.state = state;
  }

  /**
   * Checks a time run's input and returns the function that applies it: no input resets the clock to the real time;
   * a time (a string or milliseconds) sets it; `{ time?, frozen? }` sets the time and freezes or unfreezes it.
   * Throws `invalid_input` without changing anything for any other input.
   */
  #timeMove(id: string, input: JsonValue | undefined): TimeMove {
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
    // The clock's own public methods make the move, so a clock another bundle or a subclass installed sees every call.
    // A clock that can report the setting those calls applied lets the log keep it; an older shared one cannot, and
    // the run keeps its original input.
    const apply = (moves: () => void): DevControlRun["appliedTime"] | undefined => {
      if (typeof clock[APPLY_CONTROL_TIME] === "function") return clock[APPLY_CONTROL_TIME](moves);
      moves();
      return undefined;
    };
    if (input === undefined) return { move: () => apply(() => clock.reset()) };
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      const target = readTime(input as JsonValue);
      return { time: target, move: () => apply(() => clock.setTime(target)) };
    }
    const keys = Object.keys(input);
    if (!keys.length || keys.some((key) => key !== "time" && key !== "frozen")) {
      return invalid("input must be a time, nothing, or { time?, frozen? } with at least one of them");
    }
    const { time, frozen } = input as { time?: JsonValue; frozen?: JsonValue };
    if (frozen !== undefined && typeof frozen !== "boolean") return invalid("frozen must be true or false");
    const target = time === undefined ? undefined : readTime(time);
    return { time: target, move: () => apply(() => clock.update({ time: target, frozen: frozen as boolean | undefined })) };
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
    const { id, label, group, kind, options, presets, bounds } = record.definition;
    const state = this.#stateOf(record);
    if (options) return Object.freeze({ id, label, group, kind, options, state });
    if (presets) return Object.freeze({ id, label, group, kind, presets, state });
    if (bounds) return Object.freeze({ id, label, group, kind, bounds, state });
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

const SHARED_REGISTRY = Symbol.for(DEV_CONTROLS_REGISTRY_MARKER);

/**
 * The page's shared registry, created on first use and installed as `window.__ITERBAR__.controls` (the page API of
 * `@iterbar/variants`, which is set up first if the page has no slots). Copies of this package loaded by different
 * bundles share it through a global symbol.
 */
export function getDevControlsRegistry(): DevControlsRegistry {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[SHARED_REGISTRY];
  if (existing instanceof DevControlsRegistry) return existing;
  if (isRegistryLike(existing)) return withStateSetter(existing);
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
export function registerDevControl(definition: NumberControlDefinition, handler: NumberHandler): () => void;
export function registerDevControl(definition: DateControlDefinition, handler: DateHandler): () => void;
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
    case "toggle":
      return previous.state;
    case "select":
    case "number":
    case "date":
      return takes(definition, previous.state) ? previous.state : definition.initial;
    default:
      return definition.initial;
  }
}

/** The kinds whose state is the value their last run applied. */
const STATEFUL_KINDS: ReadonlySet<DevControlKind> = new Set(["select", "toggle", "number", "date"]);

function checkedInput(id: string, input: JsonValue | undefined): JsonValue | undefined {
  if (input === undefined) return undefined;
  const frozen = frozenJsonCopy(input);
  if (frozen === undefined) {
    throw new DevControlError("invalid_input", `Iterbar dev control "${id}": input must be JSON`);
  }
  return frozen;
}

function assertSelectOption(definition: ValidDefinition, input: JsonValue | undefined): asserts input is string {
  if (takes(definition, input)) return;
  throw new DevControlError(
    "invalid_option",
    `Iterbar dev control "${definition.id}" has no option ${JSON.stringify(input ?? null)}; `
    + `its options are ${definition.options!.map((option) => option.id).join(", ")}`,
  );
}

/** Why a number or date control refuses `input`, or `null` when it takes it. */
function inputProblem(definition: ValidDefinition, input: JsonValue | undefined): string | null {
  return definition.kind === "number" ? numberProblem(definition.bounds!, input) : dateProblem(definition.bounds!, input);
}

/** Whether a select, number or date control takes `value` as its state. */
function takes(definition: ValidDefinition, value: unknown): boolean {
  if (definition.kind === "select") return definition.options!.some((option) => option.id === value);
  if (definition.kind === "number" || definition.kind === "date") return inputProblem(definition, value as JsonValue) === null;
  return false;
}

/** A mutable copy of a frozen JSON value, for a handler to keep or change. */
function thaw(value: JsonValue | undefined): JsonValue | undefined {
  return value === undefined || value === null || typeof value !== "object" ? value : JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * What a time run can change on the clock: the frozen time, or while it runs its offset from the real time. `undefined`
 * for a clock whose state cannot be read, which must not stop the run.
 */
function clockSetting(clock: DevClock): string | undefined {
  try {
    const { time, offset, frozen } = clock.state();
    return frozen ? `frozen:${time}` : `running:${offset}`;
  } catch {
    return undefined;
  }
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

/** Each older registry's view with `setState`, so the mismatch warning shows once and callers get one object. */
const olderRegistryViews = new WeakMap<object, DevControlsRegistry>();

/**
 * An older copy of this package may own the page's registry and lack `setState`. Its controls and subscribers stay on
 * that one registry; `setState` then refuses with a `not_runnable` error naming the mismatch instead of a `TypeError`.
 * A registry that cannot take the method (frozen or sealed) is reached through a view that adds it.
 */
function withStateSetter(existing: object): DevControlsRegistry {
  const registry = existing as DevControlsRegistry;
  if (typeof (registry as Partial<DevControlsRegistry>).setState === "function") return registry;
  const known = olderRegistryViews.get(existing);
  if (known) return known;
  console.warn("Iterbar: the page's dev controls registry comes from an older @iterbar/controls without setState; use one version of @iterbar/controls in every bundle.");
  const setState: DevControlsRegistry["setState"] = (id) => {
    throw new DevControlError(
      "not_runnable",
      `Iterbar dev control ${JSON.stringify(String(id))}: the page's dev controls registry comes from an older @iterbar/controls that cannot set state; use one version of @iterbar/controls in every bundle`,
    );
  };
  let view = registry;
  if (Object.isExtensible(registry)) {
    Object.defineProperty(registry, "setState", { value: setState, configurable: true, enumerable: false, writable: false });
  } else {
    // A separate target: a frozen registry's own properties would bind the proxy to return them unchanged.
    view = new Proxy(Object.create(null) as DevControlsRegistry, {
      get(_view, key) {
        if (key === "setState") return setState;
        const value: unknown = Reflect.get(registry, key, registry);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(registry) : value;
      },
      has: (_view, key) => key === "setState" || Reflect.has(registry, key),
    });
  }
  olderRegistryViews.set(existing, view);
  return view;
}

function isRegistryLike(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof DevControlsRegistry, unknown>>;
  return typeof candidate.register === "function" && typeof candidate.run === "function"
    && typeof candidate.subscribe === "function" && typeof candidate.api === "object";
}
