import type { CollectWindow, ErrorEvidenceEvent } from "catchfn";
import { engineStackStyle, MASKED, type StackStyle } from "./mask.js";

/**
 * Most characters of a stack kept until it is masked: whole lines only, about 50 long frames. The frames after them are
 * left out (at most 50 frames are read), so neither the buffer nor masking grows with what a page writes.
 */
export const MAX_STACK_CHARS = 16_384;

/** `descriptor[field]` only when the descriptor has that field itself: an inherited one may be the page's accessor. */
function ownField(descriptor: PropertyDescriptor | undefined, field: "get" | "value"): unknown {
  return descriptor !== undefined && Object.hasOwn(descriptor, field) ? descriptor[field] : undefined;
}

/**
 * The global constructor `owner`'s `prototype`, or `undefined`: read once, when the bar loads, through own data
 * properties only, so no getter the page put on the global runs.
 */
function intrinsicPrototype(owner: string): object | undefined {
  try {
    const constructor = ownField(Object.getOwnPropertyDescriptor(globalThis, owner), "value");
    if (typeof constructor !== "function") return undefined;
    const prototype = ownField(Object.getOwnPropertyDescriptor(constructor, "prototype"), "value");
    return typeof prototype === "object" && prototype !== null ? prototype : undefined;
  } catch {
    return undefined;
  }
}

/** `prototype[key]`'s own accessor getter, or `undefined`: read once, when the bar loads. */
function intrinsicGetter(owner: string, key: string): ((this: unknown) => unknown) | undefined {
  try {
    const prototype = intrinsicPrototype(owner);
    if (prototype === undefined) return undefined;
    const get = ownField(Object.getOwnPropertyDescriptor(prototype, key), "get");
    return typeof get === "function" ? get as (this: unknown) => unknown : undefined;
  } catch {
    return undefined;
  }
}

/** A platform function read once, when the bar loads, or `undefined`. */
function intrinsicFunction<T extends (...args: never[]) => unknown>(read: () => unknown): T | undefined {
  try {
    const found = read();
    return typeof found === "function" ? found as T : undefined;
  } catch {
    return undefined;
  }
}

/*
 * Built-in precondition: the functions and getters below (`Error.isError`, `DOMException.prototype.code`, the
 * `Error.prototype.stack` getter a thrown error's stack is read with, the `ErrorEvent` and `PromiseRejectionEvent`
 * getters, `addEventListener`, `removeEventListener` and `Date.now`) are taken from the page's globals as they are when
 * this module loads: one the page replaced before then runs in the built-in's place; one it replaces later is not
 * called for a thrown value. Every other built-in used here or by {@link engineStackStyle} is looked up when used and
 * runs whatever the page has installed then: among them the global `Error` and its `stack`, which the stack-style
 * probe reads the first time a style is needed (an error recorded or evidence masked, possibly before any error), and
 * the `Reflect`, `Object`, `Array`, `Math`, `String` and `Number` built-ins. Every guarantee in this module that no
 * page code runs holds only when the page has not replaced the former before the bar loads, nor any other at all.
 */
const ERROR_EVENT_ERROR = intrinsicGetter("ErrorEvent", "error");
const ERROR_EVENT_FILENAME = intrinsicGetter("ErrorEvent", "filename");
const ERROR_EVENT_LINENO = intrinsicGetter("ErrorEvent", "lineno");
const ERROR_EVENT_COLNO = intrinsicGetter("ErrorEvent", "colno");
const REJECTION_REASON = intrinsicGetter("PromiseRejectionEvent", "reason");
/**
 * Firefox writes an error's stack through this accessor of `Error.prototype`. Called only on an ordinary error (see
 * {@link isOrdinaryError}): on any other receiver Firefox's getter walks its prototype chain, running a page proxy's
 * traps there.
 */
const ERROR_STACK = intrinsicGetter("Error", "stack");
/**
 * `DOMException.prototype`'s own `code` getter, read when the bar loads like every platform function here: a brand
 * check that throws for a receiver that is not a DOMException, without reading its properties or prototype chain.
 */
const DOM_EXCEPTION_CODE = intrinsicGetter("DOMException", "code");
/**
 * `Error.isError`: tells an error apart from any other value without running any of its code, a proxy's included
 * (unless the page replaced it before the bar loaded; see the built-in precondition above). It accepts an ordinary error and, in Firefox, a DOMException.
 */
const IS_ERROR = intrinsicFunction<(value: unknown) => boolean>(() => Reflect.get(Error, "isError"));
const ADD_LISTENER = intrinsicFunction<EventTarget["addEventListener"]>(() => EventTarget.prototype.addEventListener);
const REMOVE_LISTENER = intrinsicFunction<EventTarget["removeEventListener"]>(() => EventTarget.prototype.removeEventListener);
const DATE_NOW = intrinsicFunction<() => number>(() => Date.now);

const NOT_READ: unique symbol = Symbol("not read");

/**
 * `get` called on `target`: a platform getter captured when the bar loads, which runs no page code if the page had not
 * replaced it by then (see the built-in precondition above). {@link NOT_READ} when it is missing or throws.
 */
function platformRead(get: ((this: unknown) => unknown) | undefined, target: unknown): unknown {
  if (!get) return NOT_READ;
  try {
    return Reflect.apply(get, target, []);
  } catch {
    return NOT_READ;
  }
}

/**
 * Whether `error`, accepted by `Error.isError`, is an ordinary ECMAScript error (a subclass's or another same-origin
 * realm's included) rather than a DOMException, which Firefox's `Error.isError` also accepts: told by
 * {@link DOM_EXCEPTION_CODE}'s brand check. Without that getter it cannot be told, and is not.
 */
const isOrdinaryError = (error: object): boolean => DOM_EXCEPTION_CODE !== undefined && platformRead(DOM_EXCEPTION_CODE, error) === NOT_READ;

/**
 * The stack text of `error`, read only on an engine that writes at-sign stacks (`style`, the only stacks whose locations
 * are kept) and only as the engine wrote it: an own data property (Safari), or, when the error has no `stack` of its
 * own and is an ordinary error, `Error.prototype`'s own accessor (Firefox); a DOMException without one keeps none. A
 * `stack` accessor the page defined is never called. At most {@link MAX_STACK_CHARS} of it are kept, cut after a whole
 * line.
 */
function atSignStack(error: object, style: StackStyle | null): string {
  if (style !== "at-sign") return MASKED;
  try {
    const own = Object.getOwnPropertyDescriptor(error, "stack");
    let stack: unknown = MASKED;
    if (own !== undefined) stack = ownField(own, "value");
    else if (isOrdinaryError(error)) stack = platformRead(ERROR_STACK, error);
    if (typeof stack !== "string") return MASKED;
    return stack.length <= MAX_STACK_CHARS ? stack : stack.slice(0, Math.max(0, stack.lastIndexOf("\n", MAX_STACK_CHARS)));
  } catch {
    return MASKED;
  }
}

/**
 * The fields a thrown or rejected `value` adds to its error event, read without running any of its code: an error
 * (a DOMException included) gets a masked `name` and its stack (see {@link atSignStack}; `style` is this engine's by
 * default), any other value, `null` and `undefined` included, a masked `value`. Nothing else of it is read, so no
 * getter, conversion or proxy trap on it, or on its prototype chain, runs, provided the page has not replaced the
 * built-ins this module uses (see the built-in precondition above). Where an error cannot
 * be told apart that way, neither is added.
 */
export function thrownFields(value: unknown, style?: StackStyle | null): Pick<ErrorEvidenceEvent, "name" | "stack" | "value"> {
  if (value === NOT_READ || !IS_ERROR) return {};
  let isError: boolean;
  try {
    isError = Reflect.apply(IS_ERROR, Error, [value]) === true;
  } catch {
    return {};
  }
  if (!isError) return { value: MASKED };
  return { name: MASKED, stack: atSignStack(value as object, style === undefined ? engineStackStyle() : style) };
}

const isLocationNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Records the page's uncaught errors and unhandled rejections as catchfn evidence events v1, in place of catchfn's
 * error collector, which serializes a rejected value and reads an error's `name`, `message` and `stack`, running any
 * getter the page put there. This reads only what the browser itself reports through its own getters: the event's
 * thrown value, script URL and numeric `lineno` and `colno`. Of the thrown value it reads nothing at all, except an
 * error's stack as the engine wrote it on an engine whose stack locations are kept. It runs no page code only if the
 * page has not replaced the built-ins it uses (see the built-in precondition above). Every text is {@link MASKED} here
 * already; {@link maskEvidenceEvent} still projects each event.
 */
export class PageErrorCapture {
  readonly #events: ErrorEvidenceEvent[] = [];
  readonly #capacity: number;
  readonly #takeSeq: (() => number | undefined) | undefined;
  #seq = 0;
  #listening = false;

  /**
   * `takeSeq` gives each event its capture order from the sequence the other collectors' events take theirs from
   * (catchfn's), so events of the same millisecond keep the order they happened in; this capture counts its own without.
   */
  constructor(capacity: number, takeSeq?: () => number | undefined) {
    this.#capacity = capacity;
    this.#takeSeq = takeSeq;
  }

  readonly #onError = (event: Event): void => {
    if (!this.#listening) return;
    const error = platformRead(ERROR_EVENT_ERROR, event);
    if (error === NOT_READ) return;
    const filename = platformRead(ERROR_EVENT_FILENAME, event);
    const lineno = platformRead(ERROR_EVENT_LINENO, event);
    const colno = platformRead(ERROR_EVENT_COLNO, event);
    this.#record({
      source: "error",
      // A cross-origin "Script error." carries no thrown value.
      ...error === null || error === undefined ? {} : thrownFields(error),
      ...typeof filename === "string" && filename !== "" ? { filename: MASKED } : {},
      ...isLocationNumber(lineno) ? { lineno } : {},
      ...isLocationNumber(colno) ? { colno } : {},
    });
  };

  readonly #onRejection = (event: Event): void => {
    if (!this.#listening) return;
    const reason = platformRead(REJECTION_REASON, event);
    if (reason !== NOT_READ) this.#record({ source: "unhandledrejection", ...thrownFields(reason) });
  };

  #record(fields: Omit<ErrorEvidenceEvent, "schemaVersion" | "kind" | "seq" | "timestamp" | "message">): void {
    const timestamp = DATE_NOW ? Reflect.apply(DATE_NOW, Date, []) : Number.NaN;
    if (!Number.isSafeInteger(timestamp) || this.#capacity === 0) return;
    let seq: number | undefined;
    try {
      seq = this.#takeSeq?.();
    } catch {
      // Counted here instead.
    }
    if (!Number.isSafeInteger(seq) || seq! < 0) {
      seq = this.#seq;
      this.#seq = seq >= Number.MAX_SAFE_INTEGER ? 0 : seq + 1;
    }
    this.#events.push(Object.freeze({ schemaVersion: 1, kind: "error", seq: seq!, timestamp, message: MASKED, ...fields }));
    if (this.#events.length > this.#capacity) this.#events.shift();
  }

  start(): void {
    if (this.#listening || !ADD_LISTENER) return;
    // Set first: a start that throws part-way is undone by stop, as the recorder does.
    this.#listening = true;
    Reflect.apply(ADD_LISTENER, globalThis, ["error", this.#onError]);
    Reflect.apply(ADD_LISTENER, globalThis, ["unhandledrejection", this.#onRejection]);
  }

  /** Stops recording at once; a listener that cannot be removed (the page wrapped the removal) records nothing more. */
  stop(): void {
    if (!this.#listening) return;
    this.#listening = false;
    if (!REMOVE_LISTENER) return;
    for (const [type, listener] of [["error", this.#onError], ["unhandledrejection", this.#onRejection]] as const) {
      try {
        Reflect.apply(REMOVE_LISTENER, globalThis, [type, listener]);
      } catch {
        // Inert while not listening; added again (not twice) on the next start.
      }
    }
  }

  /** The recorded events whose time lies in the window, oldest first. */
  collect({ since, until }: CollectWindow): readonly ErrorEvidenceEvent[] {
    return this.#events.filter(({ timestamp }) => (since === undefined || timestamp >= since) && (until === undefined || timestamp <= until));
  }
}
