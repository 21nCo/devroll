import { PAGE_API_GLOBAL } from "@iterbar/core";
import { getVariantsRegistry } from "@iterbar/variants";
import { frozenJsonCopy, type JsonValue } from "./json.js";
import {
  ACTION_LOG_LIMIT, DevControlError, MAX_DEV_CONTROLS, validateDevControlDefinition, type ActionControlDefinition, type ActionHandler,
  type DevControlDefinition, type DevControlHandler, type DevControlInfo, type DevControlKind, type DevControlRun, type DevControlsApi,
  type DevControlsRegistryOptions, type DevControlsSnapshot, type SelectControlDefinition, type SelectHandler,
  type ToggleControlDefinition, type ToggleHandler, type ValidDefinition, type ValueControlDefinition, type ValueSource,
} from "./definition.js";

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

/**
 * The dev controls registered on one page. Controls are kept by id: registering an id again replaces the earlier
 * registration (as a hot update does), keeping a select's or toggle's state when it is still valid. Handlers stay in
 * the page; only definitions, states and the action log leave it.
 */
export class DevControlsRegistry {
  readonly #controls = new Map<string, ControlRecord>();
  readonly #listeners = new Set<(snapshot: DevControlsSnapshot) => void>();
  readonly #now: () => number;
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

  get [Symbol.toStringTag](): string {
    return DEV_CONTROLS_REGISTRY_MARKER;
  }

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
    return [...this.#controls.values()].map(info);
  }

  /** The control's state; it is frozen, so it never changes under the caller. */
  state(id: string): JsonValue {
    return this.#record(id).state;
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

  /** Calls the handler and records the run; never rejects. */
  async #execute(record: ControlRecord, argument: JsonValue | undefined): Promise<DevControlRun> {
    const { definition } = record;
    const id = definition.id;
    const time = new Date(this.#now()).toISOString();
    let entry: { -readonly [K in keyof DevControlRun]: DevControlRun[K] } = { seq: 0, id, time, ok: true };
    if (argument !== undefined) entry.input = argument;
    try {
      // The handler gets its own copy: the log keeps the input it was called with, whatever the handler does to it.
      const returned: unknown = await (record.handler as (value: JsonValue | undefined) => unknown)(thaw(argument));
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

  #notify(): void {
    if (!this.#listeners.size) return;
    // One snapshot per change, delivered in order: a change a listener makes is delivered after the current snapshot
    // has reached every listener, so every listener sees every change and never an older snapshot after a newer one.
    this.#pending.push(this.getSnapshot());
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
export function registerDevControl(definition: DevControlDefinition, handler: DevControlHandler): () => void;
export function registerDevControl(definition: DevControlDefinition, handler: DevControlHandler): () => void {
  // On a server (server-side rendering, no window) nothing is registered: no page globals are installed in the server
  // process and no value source starts there. The definition is still checked, so mistakes show up either way.
  if (typeof window === "undefined") {
    validateDevControlDefinition(definition);
    return () => {};
  }
  return getDevControlsRegistry().register(definition, handler);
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

function info(record: ControlRecord): DevControlInfo {
  const { id, label, group, kind, options } = record.definition;
  const { state } = record;
  return Object.freeze(options ? { id, label, group, kind, options, state } : { id, label, group, kind, state });
}

/** A mutable copy of a frozen JSON value, for a handler to keep or change. */
function thaw(value: JsonValue | undefined): JsonValue | undefined {
  return value === undefined || value === null || typeof value !== "object" ? value : JSON.parse(JSON.stringify(value)) as JsonValue;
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
