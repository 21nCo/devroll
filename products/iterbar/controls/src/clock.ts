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

export interface DevClockOptions {
  /** The real time the dev time follows; defaults to `Date.now`. */
  readonly realNow?: () => number;
}

/** The largest time a `Date` can hold, in either direction from the epoch. */
const MAX_TIME = 8.64e15;
const TIME_OF_DAY = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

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
    if (this.#frozenAt === undefined) {
      this.#change(() => this.#offset = ms);
    } else {
      this.#change(() => {
        this.#offset = ms;
        this.#frozenAt = clampTime(this.#realNow() + ms);
      });
    }
  }

  /**
   * Sets the dev time. `time` is a `Date`, milliseconds since the epoch, an ISO 8601 date-time (`"2026-03-08T17:00"`,
   * read in the page's time zone when it names none) or a time of day (`"17:00"`, `"17:00:30"`), which is that time
   * on the dev clock's current date in the page's time zone. A frozen clock stays frozen at the new time; a running
   * one keeps running from it. Throws a `RangeError` for a time it cannot read.
   */
  setTime(time: DevClockTime): void {
    const target = resolveDevClockTime(time, this.now());
    this.#change(() => {
      if (this.#frozenAt === undefined) this.#offset = target - this.#realNow();
      else this.#frozenAt = target;
    });
  }

  /** Stops the dev time where it is now. Does nothing when it is already frozen. */
  freeze(): void {
    if (this.#frozenAt !== undefined) return;
    this.#change(() => this.#frozenAt = this.now());
  }

  /** Lets a frozen dev time run again from where it stopped. Does nothing when it is running. */
  unfreeze(): void {
    const frozenAt = this.#frozenAt;
    if (frozenAt === undefined) return;
    this.#change(() => {
      this.#offset = frozenAt - this.#realNow();
      this.#frozenAt = undefined;
    });
  }

  /** Back to the real time, running. */
  reset(): void {
    this.#change(() => {
      this.#offset = 0;
      this.#frozenAt = undefined;
    });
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

  /** Applies `update` and notifies the listeners when it changed the clock's settings. */
  #change(update: () => void): void {
    const before = [this.#offset, this.#frozenAt];
    update();
    if (before[0] === this.#offset && before[1] === this.#frozenAt) return;
    if (!this.#listeners.size) return;
    const state = this.state();
    for (const { listener } of [...this.#listeners]) {
      try {
        listener(state);
      } catch (error) {
        console.error("Iterbar dev clock: a listener threw", error);
      }
    }
  }
}

/**
 * Reads a {@link DevClockTime} as milliseconds since the epoch; a time of day is placed on the date of `reference`
 * in the page's time zone. Throws a `RangeError` for a time it cannot read. A time of day that the zone skips (the
 * hour a daylight-saving change jumps over) lands where `Date` puts it, after the jump.
 */
export function resolveDevClockTime(time: DevClockTime, reference: number): number {
  let result = Number.NaN;
  if (time instanceof Date) {
    result = time.getTime();
  } else if (typeof time === "number") {
    result = time;
  } else if (typeof time === "string") {
    const clock = TIME_OF_DAY.exec(time);
    if (clock) {
      const [hours, minutes, seconds, fraction = "0"] = [Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0), clock[4]];
      if (hours < 24 && minutes < 60 && seconds < 60) {
        const day = new Date(reference);
        result = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, seconds, Number(fraction.padEnd(3, "0"))).getTime();
      }
    } else if (DATE_TIME.test(time)) {
      result = Date.parse(time);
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

function clampTime(time: number): number {
  return Math.min(MAX_TIME, Math.max(-MAX_TIME, time));
}

function describe(time: unknown): string {
  if (typeof time === "string") return JSON.stringify(time.slice(0, 64));
  if (typeof time === "number") return String(time);
  return time instanceof Date ? "Invalid Date" : typeof time;
}

function isClockLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof DevClock, unknown>>;
  return typeof candidate.now === "function" && typeof candidate.setTime === "function" && typeof candidate.onChange === "function";
}
