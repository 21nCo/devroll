/**
 * Iterbar's dev clock: the time an app reads through {@link now}, which a dev control can move or freeze. It never
 * changes `Date` or the system clock; only code that calls `now()` sees the dev time.
 */

/** A time the clock can be set to. */
export type DevClockTime = Date | number | string;

/** The clock's settings and the time they give, as listeners and the `time` control see them. */
export interface DevClockState {
  /** The dev time, in milliseconds since the epoch (what {@link DevClock.now} returns). */
  readonly time: number;
  /** How far the dev time is from the real time, in milliseconds. */
  readonly offset: number;
  /** Whether the dev time is frozen: it does not advance until {@link DevClock.unfreeze} or {@link DevClock.reset}. */
  readonly frozen: boolean;
}

type ClockUpdate = { readonly time?: DevClockTime; readonly frozen?: boolean };

/** The absolute setting a time move gave the clock: the time it was set to and whether it is frozen. */
type AppliedTime = { readonly time: number; readonly frozen: boolean };

/** Shared by the registry and clocks installed by other copies of this package. */
export const APPLY_CONTROL_TIME = Symbol.for("iterbar.controls.clock.applyControlTime");

export interface DevClockOptions {
  /** The real time the dev time follows; defaults to `Date.now`. */
  readonly realNow?: () => number;
}

/** The largest time a `Date` can hold, in either direction from the epoch. */
const MAX_TIME = 8.64e15;
const TIME_OF_DAY = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
/** A date-time, with a four-digit year or the signed six-digit one `Date.toISOString()` gives far from today. */
const DATE_TIME = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T\d{2}:\d{2}/;

/**
 * A dev clock: the real time plus an offset, or a frozen time. Each method that changes it calls the
 * {@link onChange} listeners once, and not at all when the change leaves the clock as it was.
 */
export class DevClock {
  readonly #realNow: () => number;
  #offset = 0;
  /** The frozen time, or `undefined` while the clock runs. */
  #frozenAt: number | undefined;
  readonly #listeners = new Set<{ readonly listener: (state: DevClockState) => void }>();
  /** States waiting to be delivered, one per change, in order. */
  readonly #pending: DevClockState[] = [];
  #notifying = false;
  /** Set while a time control runs its clock calls; holds the setting their first change applied. */
  #capture: { closed: boolean; applied?: AppliedTime } | undefined;

  constructor(options: DevClockOptions = {}) {
    this.#realNow = options.realNow ?? Date.now;
  }

  /** The dev time in milliseconds since the epoch: the frozen time, or the real time plus the offset. */
  now(): number {
    return this.#frozenAt ?? clampTime(this.#realNow() + this.#offset);
  }

  /** The clock's current settings and time. */
  state(): DevClockState {
    const time = this.now();
    return Object.freeze({ time, offset: this.#frozenAt === undefined ? this.#offset : time - this.#realNow(), frozen: this.#frozenAt !== undefined });
  }

  /** Puts the dev time `ms` milliseconds from the real time. A frozen clock stays frozen, at the real time plus `ms`. */
  setOffset(ms: number): void {
    if (typeof ms !== "number" || !Number.isFinite(ms)) throw new TypeError("setOffset(ms) needs a finite number of milliseconds");
    this.#change(() => {
      if (this.#frozenAt === undefined) this.#offset = ms;
      else this.#frozenAt = clampTime(this.#realNow() + ms);
    });
  }

  /**
   * Sets the dev time. `time` is a `Date`, milliseconds since the epoch, an ISO 8601 date-time (`"2026-03-08T17:00"`,
   * read in the page's time zone when it names none) or a time of day (`"17:00"`, `"17:00:30"`), which is that time
   * on the dev clock's current date in the page's time zone. A frozen clock stays frozen at the new time; a running
   * one keeps running from it. Throws a `RangeError` for a time it cannot read.
   */
  setTime(time: DevClockTime): void {
    this.update({ time: resolveDevClockTime(time, this.now()) });
  }

  /**
   * Sets the time and freezes or unfreezes the clock in one change, so listeners hear only the end result. `time` is
   * read as {@link setTime} reads it; with `frozen` alone it is {@link freeze} or {@link unfreeze}. Throws a
   * `RangeError`, changing nothing, for a time it cannot read.
   */
  update(changes: ClockUpdate): void {
    const { time, frozen } = changes;
    if (frozen !== undefined && typeof frozen !== "boolean") throw new TypeError("frozen must be true or false");
    const target = time === undefined ? undefined : resolveDevClockTime(time, this.now());
    // Without a time, a clock already frozen or running as asked is left alone (re-reading it could move it by a tick).
    if (target === undefined && (frozen === undefined || frozen === (this.#frozenAt !== undefined))) return;
    this.#change(() => {
      const at = target ?? this.now();
      const freezes = frozen ?? this.#frozenAt !== undefined;
      if (freezes) {
        this.#frozenAt = at;
      } else {
        this.#offset = at - this.#realNow();
        this.#frozenAt = undefined;
      }
      // The time set, not a second reading of the clock, which a running clock could have moved on by a tick.
      return { time: at, frozen: freezes };
    });
  }

  /** Stops the dev time where it is now. Does nothing when it is already frozen. */
  freeze(): void {
    if (this.#frozenAt === undefined) this.update({ frozen: true });
  }

  /** Lets a frozen dev time run again from where it stopped. Does nothing when it is running. */
  unfreeze(): void {
    if (this.#frozenAt !== undefined) this.update({ frozen: false });
  }

  /** Back to the real time, running. */
  reset(): void {
    this.#change(() => {
      this.#offset = 0;
      this.#frozenAt = undefined;
    });
  }

  /**
   * Runs `moves`, a time control's calls to this clock's public methods, and returns the setting their first change
   * gave the clock, as it was set and before any listener could move the clock again. It is empty when that change
   * left no time for a replay to repeat: a freeze or unfreeze that found the clock as asked, or a reset (which a
   * replay repeats as a reset, to the real time of its day).
   */
  [APPLY_CONTROL_TIME](moves: () => void): AppliedTime | Record<string, never> {
    const previous = this.#capture;
    const capture: { closed: boolean; applied?: AppliedTime } = { closed: false };
    this.#capture = capture;
    try {
      moves();
    } finally {
      this.#capture = previous;
    }
    return capture.applied ?? {};
  }

  /**
   * Calls `listener` with the clock's state after each change; returns the function that stops it. Each call adds its
   * own subscription, so subscribing one function twice calls it twice until each is stopped.
   */
  onChange(listener: (state: DevClockState) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("onChange(listener) needs a function");
    const entry = { listener };
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  /**
   * Applies `update` and notifies the listeners when it changed what the clock reads: the frozen time, or while
   * running the offset. A running clock's offset left over from before a freeze does not count.
   */
  #change(update: () => AppliedTime | void): void {
    const before = this.#setting();
    const applied = update();
    // Only the change a time control made counts: a listener's later change to the clock is not that control's.
    if (this.#capture && !this.#capture.closed) {
      this.#capture.closed = true;
      if (applied) this.#capture.applied = applied;
    }
    if (before === this.#setting()) return;
    if (!this.#listeners.size) return;
    // One state per change, delivered in order: a change a listener makes is delivered once the current state has
    // reached every listener, so no listener sees an older state after a newer one.
    this.#pending.push(this.state());
    if (this.#notifying) return;
    this.#notifying = true;
    try {
      for (let state = this.#pending.shift(); state; state = this.#pending.shift()) {
        for (const { listener } of [...this.#listeners]) {
          try {
            const result: unknown = listener(state);
            if (isThenable(result)) {
              Promise.resolve(result).catch((error: unknown) => console.error("Iterbar dev clock: a listener failed", error));
            }
          } catch (error) {
            console.error("Iterbar dev clock: a listener threw", error);
          }
        }
      }
    } finally {
      this.#notifying = false;
    }
  }

  #setting(): string {
    return this.#frozenAt === undefined ? `running:${this.#offset}` : `frozen:${this.#frozenAt}`;
  }
}

/**
 * Reads a {@link DevClockTime} as milliseconds since the epoch; a time of day is placed on the date of `reference`
 * in the page's time zone. Throws a `RangeError` for a time it cannot read. A time of day that the zone skips (the
 * hour a daylight-saving change jumps over) lands where `Date` puts it, after the jump.
 */
export function resolveDevClockTime(time: DevClockTime, reference: number): number {
  // A Date, from this realm or another (an iframe), gives its own time.
  const date = dateTime(time);
  let result = date ?? Number.NaN;
  if (date !== undefined) {
    // Already read.
  } else if (typeof time === "number") {
    result = time;
  } else if (typeof time === "string") {
    const clock = TIME_OF_DAY.exec(time);
    if (clock) {
      const [hours, minutes, seconds, fraction = "0"] = [Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0), clock[4]];
      if (hours < 24 && minutes < 60 && seconds < 60) {
        // setHours keeps the reference's date as it is (the Date constructor would read years 0 to 99 as 1900s).
        result = new Date(reference).setHours(hours, minutes, seconds, Number(fraction.padEnd(3, "0")));
      }
    } else {
      const date = DATE_TIME.exec(time);
      // Date.parse moves an impossible day (February 30) into the next month; refuse it instead.
      if (date && isCalendarDate(Number(date[1]), Number(date[2]), Number(date[3]))) result = Date.parse(time);
    }
  }
  if (!Number.isFinite(result) || Math.abs(result) > MAX_TIME) {
    throw new RangeError(`Iterbar dev clock: cannot read the time ${describe(time)}; use a Date, milliseconds, an ISO 8601 date-time or "HH:MM"`);
  }
  return result;
}

const SHARED_CLOCK = Symbol.for("iterbar.controls.clock.v1");

/** The page's shared dev clock, created on first use. Copies of this package loaded by different bundles share it. */
export function getDevClock(): DevClock {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[SHARED_CLOCK];
  if (existing instanceof DevClock || isClockLike(existing)) return existing as DevClock;
  const clock = new DevClock();
  Object.defineProperty(holder, SHARED_CLOCK, { value: clock, configurable: true, enumerable: false });
  return clock;
}

/** The dev time in milliseconds since the epoch, from the page's shared dev clock; use it where the app reads `Date.now()`. */
export function now(): number {
  return getDevClock().now();
}

/** A Date's time (`NaN` for an invalid one), from any realm; `undefined` for anything that is not a Date. */
function dateTime(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return Date.prototype.getTime.call(value);
  } catch {
    return undefined;
  }
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null
    && typeof (value as { then?: unknown }).then === "function";
}

function clampTime(time: number): number {
  return Math.min(MAX_TIME, Math.max(-MAX_TIME, time));
}

function describe(time: unknown): string {
  if (typeof time === "string") return JSON.stringify(time.slice(0, 64));
  if (typeof time === "number") return String(time);
  return dateTime(time) !== undefined ? "Invalid Date" : time === null ? "null" : typeof time;
}

const CLOCK_METHODS = ["now", "state", "setOffset", "setTime", "update", "freeze", "unfreeze", "reset", "onChange"] as const;

function isClockLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof DevClock, unknown>>;
  return CLOCK_METHODS.every((method) => typeof candidate[method] === "function");
}
