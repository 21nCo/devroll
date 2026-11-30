import type { CollectWindow, ErrorEvidenceEvent } from "catchfn";
import { engineStackStyle, MASKED } from "./mask.js";

/** `prototype[key]`'s own accessor getter, or `undefined`: read once, when the bar loads. */
function intrinsicGetter(owner: string, key: string): ((this: unknown) => unknown) | undefined {
  try {
    const prototype: unknown = (Reflect.get(globalThis, owner) as { prototype?: unknown } | undefined)?.prototype;
    if (typeof prototype !== "object" || prototype === null) return undefined;
    const get = Object.getOwnPropertyDescriptor(prototype, key)?.get;
    return typeof get === "function" ? get : undefined;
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

const ERROR_EVENT_ERROR = intrinsicGetter("ErrorEvent", "error");
const ERROR_EVENT_FILENAME = intrinsicGetter("ErrorEvent", "filename");
const ERROR_EVENT_LINENO = intrinsicGetter("ErrorEvent", "lineno");
const ERROR_EVENT_COLNO = intrinsicGetter("ErrorEvent", "colno");
const REJECTION_REASON = intrinsicGetter("PromiseRejectionEvent", "reason");
/** Firefox writes an error's stack through this accessor of `Error.prototype`. */
const ERROR_STACK = intrinsicGetter("Error", "stack");
/** `Error.isError`: tells an error apart from any other value without running any of its code, a proxy's included. */
const IS_ERROR = intrinsicFunction<(value: unknown) => boolean>(() => Reflect.get(Error, "isError"));
const ADD_LISTENER = intrinsicFunction<EventTarget["addEventListener"]>(() => EventTarget.prototype.addEventListener);
const REMOVE_LISTENER = intrinsicFunction<EventTarget["removeEventListener"]>(() => EventTarget.prototype.removeEventListener);
const DATE_NOW = intrinsicFunction<() => number>(() => Date.now);

const NOT_READ: unique symbol = Symbol("not read");

/** `get` called on `target`: a platform getter, which runs no page code. {@link NOT_READ} when it is missing or throws. */
function platformRead(get: ((this: unknown) => unknown) | undefined, target: unknown): unknown {
  if (!get) return NOT_READ;
  try {
    return Reflect.apply(get, target, []);
  } catch {
    return NOT_READ;
  }
}

/**
 * The stack text of `error`, a real error, read only on an engine that writes at-sign stacks (the only stacks whose
 * locations are kept) and only as the engine wrote it: an own data property (Safari), or `Error.prototype`'s own
 * accessor (Firefox) when the error has no `stack` of its own. A `stack` accessor the page defined is never called.
 */
function atSignStack(error: object): string {
  if (engineStackStyle() !== "at-sign") return MASKED;
  try {
    const own = Object.getOwnPropertyDescriptor(error, "stack");
    const stack: unknown = own === undefined ? platformRead(ERROR_STACK, error) : own.value;
    return typeof stack === "string" ? stack : MASKED;
  } catch {
    return MASKED;
  }
}

/**
 * The fields a thrown or rejected `value` adds to its error event, read without running any of its code: an error
 * gets a masked `name` and its stack (see {@link atSignStack}), any other value a masked `value`. Nothing else of it is
 * read, so a getter or proxy trap on it never runs. Where an error cannot be told apart that way, neither is added.
 */
function thrownFields(value: unknown): Pick<ErrorEvidenceEvent, "name" | "stack" | "value"> {
  if (value === undefined || value === null || value === NOT_READ || !IS_ERROR) return {};
  let isError: boolean;
  try {
    isError = Reflect.apply(IS_ERROR, Error, [value]) === true;
  } catch {
    return {};
  }
  return isError ? { name: MASKED, stack: atSignStack(value as object) } : { value: MASKED };
}

const isLocationNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Records the page's uncaught errors and unhandled rejections as catchfn evidence events v1, in place of catchfn's
 * error collector, which serializes a rejected value and reads an error's `name`, `message` and `stack`, running any
 * getter the page put there. This reads only what the browser itself reports through its own getters: the event's
 * thrown value, script URL and numeric `lineno` and `colno`. Of the thrown value it reads nothing at all, except an
 * error's stack as the engine wrote it on an engine whose stack locations are kept. Every text is {@link MASKED} here
 * already; {@link maskEvidenceEvent} still projects each event.
 */
export class PageErrorCapture {
  readonly #events: ErrorEvidenceEvent[] = [];
  readonly #capacity: number;
  #seq = 0;
  #listening = false;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  readonly #onError = (event: Event): void => {
    const error = platformRead(ERROR_EVENT_ERROR, event);
    if (error === NOT_READ) return;
    const filename = platformRead(ERROR_EVENT_FILENAME, event);
    const lineno = platformRead(ERROR_EVENT_LINENO, event);
    const colno = platformRead(ERROR_EVENT_COLNO, event);
    this.#record({
      source: "error",
      ...thrownFields(error),
      ...typeof filename === "string" && filename !== "" ? { filename: MASKED } : {},
      ...isLocationNumber(lineno) ? { lineno } : {},
      ...isLocationNumber(colno) ? { colno } : {},
    });
  };

  readonly #onRejection = (event: Event): void => {
    const reason = platformRead(REJECTION_REASON, event);
    if (reason !== NOT_READ) this.#record({ source: "unhandledrejection", ...thrownFields(reason) });
  };

  #record(fields: Omit<ErrorEvidenceEvent, "schemaVersion" | "kind" | "seq" | "timestamp" | "message">): void {
    const timestamp = DATE_NOW ? Reflect.apply(DATE_NOW, Date, []) : Number.NaN;
    if (!Number.isSafeInteger(timestamp) || this.#capacity === 0) return;
    const seq = this.#seq;
    this.#seq = seq >= Number.MAX_SAFE_INTEGER ? 0 : seq + 1;
    this.#events.push(Object.freeze({ schemaVersion: 1, kind: "error", seq, timestamp, message: MASKED, ...fields }));
    if (this.#events.length > this.#capacity) this.#events.shift();
  }

  start(): void {
    if (this.#listening || !ADD_LISTENER) return;
    // Set first: a start that throws part-way is undone by stop, as the recorder does.
    this.#listening = true;
    Reflect.apply(ADD_LISTENER, globalThis, ["error", this.#onError]);
    Reflect.apply(ADD_LISTENER, globalThis, ["unhandledrejection", this.#onRejection]);
  }

  stop(): void {
    if (!this.#listening || !REMOVE_LISTENER) return;
    this.#listening = false;
    Reflect.apply(REMOVE_LISTENER, globalThis, ["error", this.#onError]);
    Reflect.apply(REMOVE_LISTENER, globalThis, ["unhandledrejection", this.#onRejection]);
  }

  /** The recorded events whose time lies in the window, oldest first. */
  collect({ since, until }: CollectWindow): readonly ErrorEvidenceEvent[] {
    return this.#events.filter(({ timestamp }) => (since === undefined || timestamp >= since) && (until === undefined || timestamp <= until));
  }
}
