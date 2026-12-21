import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPLY_CONTROL_TIME } from "./clock.js";
import {
  createDevControlsRegistry,
  DevClock,
  DevControlError,
  getDevClock,
  now,
  resolveDevClockTime,
  type DevClockState,
  type DevControlsSnapshot,
} from "./index.js";

// A fixed zone with a daylight-saving change: in 2026 New York moves from UTC-5 to UTC-4 at 02:00 on March 8.
const TEST_ZONE = "America/New_York";
let savedZone: string | undefined;

beforeAll(() => {
  savedZone = process.env.TZ;
  process.env.TZ = TEST_ZONE;
});

afterAll(() => {
  if (savedZone === undefined) delete process.env.TZ;
  else process.env.TZ = savedZone;
});

const HOUR = 3_600_000;
/** 2026-03-06 09:30 in New York (UTC-5). */
const START = Date.UTC(2026, 2, 6, 14, 30);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

function localParts(time: number) {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
}

describe("the dev clock", () => {
  it("runs in the test zone", () => {
    expect(new Date(START).getTimezoneOffset()).toBe(300);
    expect(localParts(START)).toEqual([2026, 3, 6, 9, 30]);
  });

  it("follows the real time until it is changed", () => {
    const clock = new DevClock();
    expect(clock.now()).toBe(START);
    vi.advanceTimersByTime(1_000);
    expect(clock.now()).toBe(START + 1_000);
    expect(clock.state()).toEqual({ time: START + 1_000, offset: 0, frozen: false });
  });

  it("adds the offset to the real time and keeps running", () => {
    const clock = new DevClock();
    clock.setOffset(2 * HOUR);
    expect(clock.now()).toBe(START + 2 * HOUR);
    vi.advanceTimersByTime(5_000);
    expect(clock.now()).toBe(START + 2 * HOUR + 5_000);
    expect(clock.state()).toEqual({ time: START + 2 * HOUR + 5_000, offset: 2 * HOUR, frozen: false });
    expect(Date.now()).toBe(START + 5_000);
  });

  it("stands still while frozen and runs on from the frozen time", () => {
    const clock = new DevClock();
    clock.setOffset(HOUR);
    clock.freeze();
    vi.advanceTimersByTime(60_000);
    expect(clock.now()).toBe(START + HOUR);
    expect(clock.state()).toEqual({ time: START + HOUR, offset: HOUR - 60_000, frozen: true });
    clock.unfreeze();
    expect(clock.now()).toBe(START + HOUR);
    vi.advanceTimersByTime(1_000);
    expect(clock.now()).toBe(START + HOUR + 1_000);
  });

  it("keeps a frozen clock frozen when its offset or time is set", () => {
    const clock = new DevClock();
    clock.freeze();
    vi.advanceTimersByTime(10_000);
    clock.setOffset(HOUR);
    expect(clock.now()).toBe(START + 10_000 + HOUR);
    clock.setTime(START - HOUR);
    vi.advanceTimersByTime(10_000);
    expect(clock.now()).toBe(START - HOUR);
    expect(clock.state().frozen).toBe(true);
  });

  it("goes back to the real time on reset", () => {
    const clock = new DevClock();
    clock.setOffset(-3 * HOUR);
    clock.freeze();
    vi.advanceTimersByTime(2_000);
    clock.reset();
    expect(clock.now()).toBe(START + 2_000);
    expect(clock.state()).toEqual({ time: START + 2_000, offset: 0, frozen: false });
    vi.advanceTimersByTime(1_000);
    expect(clock.now()).toBe(START + 3_000);
  });

  it("sets a time of day on today's date in the page's time zone", () => {
    const clock = new DevClock();
    clock.setTime("17:00");
    expect(localParts(clock.now())).toEqual([2026, 3, 6, 17, 0]);
    expect(clock.now()).toBe(Date.UTC(2026, 2, 6, 22, 0));
    vi.advanceTimersByTime(30_000);
    expect(new Date(clock.now()).getSeconds()).toBe(30);
    clock.setTime("08:15:30.5");
    expect(clock.now()).toBe(Date.UTC(2026, 2, 6, 13, 15, 30, 500));
  });

  it("places a time of day on the dev clock's date, not the real one", () => {
    const clock = new DevClock();
    clock.setTime("2026-03-20T12:00");
    clock.setTime("17:00");
    expect(localParts(clock.now())).toEqual([2026, 3, 20, 17, 0]);
  });

  it("reads Dates, milliseconds and ISO date-times", () => {
    const clock = new DevClock();
    clock.setTime(new Date(Date.UTC(2027, 0, 1)));
    expect(clock.now()).toBe(Date.UTC(2027, 0, 1));
    clock.setTime(Date.UTC(2025, 5, 1));
    expect(clock.now()).toBe(Date.UTC(2025, 5, 1));
    clock.setTime("2026-07-04T12:00:00Z");
    expect(clock.now()).toBe(Date.UTC(2026, 6, 4, 12));
    clock.setTime("2026-07-04T12:00");
    expect(clock.now()).toBe(Date.UTC(2026, 6, 4, 16));
  });

  it.each([
    ["24:00"],
    ["12:60"],
    ["5pm"],
    ["tomorrow"],
    ["2026-03-06"],
    ["2026-02-30T17:00:00Z"],
    ["2026-02-29T17:00"],
    ["2026-13-01T17:00"],
    [""],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [9e15],
    [new Date(Number.NaN)],
    [{}],
    [undefined],
    [null],
    [{ [Symbol.toStringTag]: "Date" }],
  ])("refuses to read case %# and leaves the clock alone", (time) => {
    const clock = new DevClock();
    clock.setOffset(HOUR);
    expect(() => clock.setTime(time as never)).toThrow(RangeError);
    expect(clock.now()).toBe(START + HOUR);
  });

  it("reads the signed six-digit years toISOString gives, and a Date with a custom tag", () => {
    const far = Date.UTC(10_000, 0, 1);
    expect(resolveDevClockTime(new Date(far).toISOString(), START)).toBe(far);
    expect(() => resolveDevClockTime("+010000-02-30T00:00:00.000Z", START)).toThrow(RangeError);
    const tagged = Object.assign(new Date(far), { [Symbol.toStringTag]: "Moment" });
    expect(resolveDevClockTime(tagged, START)).toBe(far);
  });

  it("leaves a clock alone when asked to freeze or run as it already does", () => {
    let real = START;
    const clock = new DevClock({ realNow: () => real++ });
    const listener = vi.fn();
    clock.onChange(listener);
    clock.update({ frozen: false });
    clock.update({});
    expect(listener).not.toHaveBeenCalled();
    expect(clock.state().offset).toBe(0);
  });

  it("reads the leap day of a leap year", () => {
    expect(resolveDevClockTime("2028-02-29T12:00Z", START)).toBe(Date.UTC(2028, 1, 29, 12));
  });

  it("keeps the year of a dev date in the years 0 to 99 when setting a time of day", () => {
    const clock = new DevClock();
    clock.setTime("0050-06-01T12:00");
    clock.setTime("17:00");
    const date = new Date(clock.now());
    expect([date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours()]).toEqual([50, 6, 1, 17]);
  });

  it("reads a Date from another realm", () => {
    const clock = new DevClock();
    const foreign = runInNewContext(`new Date(${Date.UTC(2027, 0, 1)})`) as Date;
    expect(foreign instanceof Date).toBe(false);
    clock.setTime(foreign);
    expect(clock.now()).toBe(Date.UTC(2027, 0, 1));
  });

  it("sets the time and the frozen flag in one change", () => {
    const clock = new DevClock();
    const listener = vi.fn();
    clock.onChange(listener);
    clock.update({ time: "17:00", frozen: true });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ time: Date.UTC(2026, 2, 6, 22), offset: Date.UTC(2026, 2, 6, 22) - START, frozen: true });
    vi.advanceTimersByTime(1_000);
    clock.update({ time: "18:00", frozen: false });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith({ time: Date.UTC(2026, 2, 6, 23), offset: Date.UTC(2026, 2, 6, 23) - START - 1_000, frozen: false });
    expect(() => clock.update({ time: "5pm", frozen: true })).toThrow(RangeError);
    expect(clock.state().frozen).toBe(false);
  });

  it("does not notify when a frozen clock's offset is set to the time it already shows", () => {
    const clock = new DevClock();
    clock.setOffset(HOUR);
    clock.freeze();
    vi.advanceTimersByTime(HOUR);
    const listener = vi.fn();
    clock.onChange(listener);
    clock.setOffset(0);
    expect(listener).not.toHaveBeenCalled();
    expect(clock.now()).toBe(START + HOUR);
  });

  it("delivers a change a listener makes after the current one, in order, to every listener", () => {
    const clock = new DevClock();
    const seen: number[] = [];
    clock.onChange((state) => {
      if (state.offset === 1) clock.setOffset(2);
    });
    clock.onChange((state) => seen.push(state.offset));
    clock.setOffset(1);
    expect(seen).toEqual([1, 2]);
  });

  it("reports an async listener's rejection", async () => {
    const clock = new DevClock();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.onChange(async () => {
      throw new Error("refresh failed");
    });
    clock.setOffset(1);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith("Iterbar dev clock: a listener failed", expect.any(Error)));
    errors.mockRestore();
  });

  it("refuses an offset that is not a finite number", () => {
    const clock = new DevClock();
    expect(() => clock.setOffset(Number.NaN)).toThrow(TypeError);
    expect(() => clock.setOffset("1" as never)).toThrow(TypeError);
    expect(clock.now()).toBe(START);
  });

  it("never changes Date or the real time", () => {
    const clock = new DevClock();
    clock.setTime("17:00");
    clock.freeze();
    expect(Date.now()).toBe(START);
    expect(new Date().getTime()).toBe(START);
  });

  it("calls each listener once per change, and not for a change that changes nothing", () => {
    const clock = new DevClock();
    const states: DevClockState[] = [];
    const stop = clock.onChange((state) => states.push(state));

    clock.setOffset(HOUR);
    clock.setOffset(HOUR);
    clock.freeze();
    clock.freeze();
    clock.unfreeze();
    clock.unfreeze();
    clock.setTime("17:00");
    clock.reset();
    clock.reset();

    expect(states).toEqual([
      { time: START + HOUR, offset: HOUR, frozen: false },
      { time: START + HOUR, offset: HOUR, frozen: true },
      { time: START + HOUR, offset: HOUR, frozen: false },
      { time: Date.UTC(2026, 2, 6, 22), offset: Date.UTC(2026, 2, 6, 22) - START, frozen: false },
      { time: START, offset: 0, frozen: false },
    ]);
    stop();
    clock.setOffset(1);
    expect(states).toHaveLength(5);
  });

  it("keeps each subscription separate and survives a throwing listener", () => {
    const clock = new DevClock();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const listener = vi.fn();
    const stopFirst = clock.onChange(listener);
    clock.onChange(listener);
    clock.onChange(() => {
      throw new Error("listener failed");
    });
    clock.setOffset(1);
    expect(listener).toHaveBeenCalledTimes(2);
    stopFirst();
    clock.setOffset(2);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it("stays correct across a daylight-saving change", () => {
    const clock = new DevClock();
    // Friday 17:00 EST, two days before the change.
    clock.setTime("17:00");
    expect(clock.now()).toBe(Date.UTC(2026, 2, 6, 22));

    // Two real days later the dev time has moved by exactly two days of elapsed time, which is 18:00 EDT.
    vi.advanceTimersByTime(48 * HOUR);
    expect(clock.now()).toBe(Date.UTC(2026, 2, 8, 22));
    expect(localParts(clock.now())).toEqual([2026, 3, 8, 18, 0]);

    // On the day of the change a time of day lands on that day's wall-clock time, in daylight time.
    clock.setTime("17:00");
    expect(clock.now()).toBe(Date.UTC(2026, 2, 8, 21));
    expect(localParts(clock.now())).toEqual([2026, 3, 8, 17, 0]);
    clock.setTime("01:30");
    expect(clock.now()).toBe(Date.UTC(2026, 2, 8, 6, 30));

    // A frozen time across the change is the same instant.
    clock.setTime("2026-03-08T01:59");
    clock.freeze();
    vi.advanceTimersByTime(2 * HOUR);
    expect(localParts(clock.now())).toEqual([2026, 3, 8, 1, 59]);
    clock.unfreeze();
    vi.advanceTimersByTime(2 * 60_000);
    expect(localParts(clock.now())).toEqual([2026, 3, 8, 3, 1]);
  });

  it("puts a time of day the change skips after the jump", () => {
    expect(resolveDevClockTime("02:30", Date.UTC(2026, 2, 8, 12))).toBe(Date.UTC(2026, 2, 8, 7, 30));
    expect(localParts(Date.UTC(2026, 2, 8, 7, 30))).toEqual([2026, 3, 8, 3, 30]);
  });
});

describe("the shared clock", () => {
  const SHARED = Symbol.for("iterbar.controls.clock.v1");

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[SHARED];
  });

  it("is one clock per page, read through now()", () => {
    const clock = getDevClock();
    expect(getDevClock()).toBe(clock);
    clock.setOffset(HOUR);
    expect(now()).toBe(START + HOUR);
  });

  it("replaces an object under the shared symbol that is not a whole clock", () => {
    Object.defineProperty(globalThis, SHARED, { value: { now: () => 1, setTime() {}, onChange() {} }, configurable: true });
    expect(getDevClock()).toBeInstanceOf(DevClock);
    expect(now()).toBe(START);
  });

  it("reuses a clock another copy of the package installed", () => {
    const other = new DevClock({ realNow: () => 42 });
    Object.defineProperty(globalThis, SHARED, { value: other, configurable: true });
    expect(getDevClock()).toBe(other);
    expect(now()).toBe(42);
  });
});

describe("the time control", () => {
  function setup() {
    const clock = new DevClock();
    const registry = createDevControlsRegistry({ clock, now: () => START });
    return { clock, registry, api: registry.api };
  }

  const presets = [
    { label: "Jump to 17:00", time: "17:00" },
    { label: "New Year", time: "2027-01-01T00:00" },
  ];

  it("lists its presets and the clock's state", () => {
    const { registry, api } = setup();
    registry.register({ id: "clock", label: "App time", group: "Time", kind: "time", options: { presets } });
    expect(api.list()).toEqual([{
      id: "clock",
      label: "App time",
      group: "Time",
      kind: "time",
      presets,
      state: { time: new Date(START).toISOString(), offset: 0, frozen: false },
    }]);
    expect(JSON.parse(JSON.stringify(api.list()))).toEqual(api.list());
  });

  it("moves the clock to a preset's time", async () => {
    const { clock, registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "clock", label: "App time", kind: "time", options: { presets } }, handler);

    const run = await api.run("clock", presets[0]!.time);
    expect(run).toMatchObject({ id: "clock", input: "17:00", ok: true });
    expect(localParts(clock.now())).toEqual([2026, 3, 6, 17, 0]);
    expect(handler).toHaveBeenCalledExactlyOnceWith("2026-03-06T22:00:00.000Z");
    expect(api.state("clock")).toEqual({ time: "2026-03-06T22:00:00.000Z", offset: Date.UTC(2026, 2, 6, 22) - START, frozen: false });

    await api.run("clock", presets[1]!.time);
    expect(clock.now()).toBe(Date.UTC(2027, 0, 1, 5));
  });

  it("freezes, unfreezes and resets the clock", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });

    await api.run("clock", { time: "17:00", frozen: true });
    vi.advanceTimersByTime(60_000);
    expect(api.state("clock")).toMatchObject({ time: "2026-03-06T22:00:00.000Z", frozen: true });
    await api.run("clock", { frozen: false });
    vi.advanceTimersByTime(1_000);
    expect(clock.now()).toBe(Date.UTC(2026, 2, 6, 22, 0, 1));
    await api.run("clock");
    expect(clock.state()).toEqual({ time: START + 61_000, offset: 0, frozen: false });
  });

  it.each([
    [true, /string or milliseconds/],
    ["5pm", /cannot read the time/],
    [{ time: "17:00", zone: "UTC" }, /time, nothing, or/],
    [{}, /time, nothing, or/],
    [{ frozen: "yes" }, /frozen must be/],
    [[1], /string or milliseconds/],
  ])("refuses the input %j without moving the clock", async (input, message) => {
    const { clock, registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "clock", label: "App time", kind: "time" }, handler);
    const error = await api.run("clock", input).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DevControlError);
    expect(error).toMatchObject({ code: "invalid_input", message: expect.stringMatching(message) });
    expect(handler).not.toHaveBeenCalled();
    expect(api.log()).toEqual([]);
    expect(clock.state()).toEqual({ time: START, offset: 0, frozen: false });
  });

  it("records the time a run applied before a listener moves the clock again", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const stop = clock.onChange(() => {
      stop();
      clock.reset();
    });
    const time = START + HOUR;
    const run = await api.run("clock", { time, frozen: true });
    expect(run.appliedTime).toEqual({ time, frozen: true });
    expect(clock.now()).toBe(START);
  });

  it("delivers the applied time before a listener's reentrant reset", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    clock.onChange(({ frozen }) => {
      if (frozen) clock.reset();
    });
    const changes: Array<[number, boolean]> = [];
    clock.onChange(({ time, frozen }) => changes.push([time, frozen]));
    const time = START + HOUR;
    const run = await api.run("clock", { time, frozen: true });
    expect(changes).toEqual([[time, true], [START, false]]);
    expect(run.appliedTime).toEqual({ time, frozen: true });
  });

  it("keeps the original input when an older clock cannot report the applied state", async () => {
    const { clock, registry, api } = setup();
    Object.defineProperty(clock, APPLY_CONTROL_TIME, { value: undefined });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    clock.onChange(({ frozen }) => {
      if (frozen) clock.reset();
    });
    const input = { time: START + HOUR, frozen: true };
    const run = await api.run("clock", input);
    expect(run).toMatchObject({ ok: true, input });
    expect(run.appliedTime).toBeUndefined();
    expect(clock.now()).toBe(START);
  });

  it("records the time a run passed the clock, resolved and before a clock override changes it", async () => {
    class ShiftedClock extends DevClock {
      override setTime(time: Parameters<DevClock["setTime"]>[0]): void {
        super.setTime(Number(time) + HOUR);
      }
    }
    const clock = new ShiftedClock({ realNow: () => START });
    Object.defineProperty(clock, APPLY_CONTROL_TIME, { value: undefined });
    const registry = createDevControlsRegistry({ clock, now: () => START });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const at17 = new Date(START).setHours(17, 0, 0, 0);
    const bare = await registry.api.run("clock", "17:00");
    expect(bare).toMatchObject({ ok: true, input: "17:00", resolvedTime: at17 });
    const both = await registry.api.run("clock", { time: START, frozen: true });
    expect(both).toMatchObject({ ok: true, resolvedTime: START });
    const freeze = await registry.api.run("clock", { frozen: false });
    const reset = await registry.api.run("clock");
    expect([freeze.resolvedTime, reset.resolvedTime]).toEqual([undefined, undefined]);
  });

  it("records the exact time a move to a time set, even when the real time moves on between clock readings", async () => {
    let real = START;
    const clock = new DevClock({ realNow: () => real++ });
    const registry = createDevControlsRegistry({ clock, now: () => START });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const time = START + HOUR;
    const run = await registry.api.run("clock", { time, frozen: false });
    expect(run.appliedTime).toEqual({ time, frozen: false });
  });

  it("records an unfreeze at the time the clock was frozen at", async () => {
    let real = START;
    const clock = new DevClock({ realNow: () => real++ });
    const registry = createDevControlsRegistry({ clock, now: () => START });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    clock.update({ time: START + HOUR, frozen: true });
    const run = await registry.api.run("clock", { frozen: false });
    expect(run.appliedTime).toEqual({ time: START + HOUR, frozen: false });
  });

  it("records nothing to replay for a reset or for a freeze or unfreeze that changes nothing", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const changed = vi.fn();
    clock.onChange(changed);
    const unfreeze = await api.run("clock", { frozen: false });
    expect(unfreeze).toMatchObject({ ok: true, input: { frozen: false }, appliedTime: {} });
    expect(changed).not.toHaveBeenCalled();
    const reset = await api.run("clock");
    expect(reset.appliedTime).toEqual({});
    clock.update({ time: START + HOUR, frozen: true });
    changed.mockClear();
    const freeze = await api.run("clock", { frozen: true });
    expect(freeze.appliedTime).toEqual({});
    expect(changed).not.toHaveBeenCalled();
  });

  it("does not take a listener's clock change for the time the control applied", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    clock.setTime(START + HOUR);
    clock.onChange(() => {
      clock.setTime(START + 2 * HOUR);
    });
    const run = await api.run("clock");
    expect(run.appliedTime).toEqual({});
    expect(clock.now()).toBe(START + 2 * HOUR);
  });

  it("calls an injected clock's own setTime, update and reset", async () => {
    const calls: string[] = [];
    class AppClock extends DevClock {
      override setTime(time: Parameters<DevClock["setTime"]>[0]): void {
        calls.push("setTime");
        super.setTime(time);
      }
      override update(changes: Parameters<DevClock["update"]>[0]): void {
        calls.push("update");
        super.update(changes);
      }
      override reset(): void {
        calls.push("reset");
        super.reset();
      }
    }
    const clock = new AppClock();
    const registry = createDevControlsRegistry({ clock, now: () => START });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const time = START + HOUR;
    const bare = await registry.api.run("clock", time);
    const both = await registry.api.run("clock", { time, frozen: true });
    await registry.api.run("clock");
    expect(calls).toEqual(["setTime", "update", "update", "reset"]);
    expect(bare.appliedTime).toEqual({ time, frozen: false });
    expect(both.appliedTime).toEqual({ time, frozen: true });
  });

  it("can reset the clock with a bound event listener", () => {
    const { clock } = setup();
    clock.setTime(START + HOUR);
    clock.freeze();
    const changed = vi.fn();
    clock.onChange(changed);
    const reset = clock.reset.bind(clock);
    Reflect.apply(reset, undefined, [new Event("click")]);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ time: START, offset: 0, frozen: false });
    expect(clock.state()).toEqual({ time: START, offset: 0, frozen: false });
  });

  it("notifies subscribers when the app moves the clock, until the control is unregistered", () => {
    const { clock, registry, api } = setup();
    const unregister = registry.register({ id: "clock", label: "App time", kind: "time" });
    const snapshots: DevControlsSnapshot[] = [];
    api.subscribe((snapshot) => snapshots.push(snapshot));
    clock.setTime("17:00");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.controls[0]!.state).toMatchObject({ time: "2026-03-06T22:00:00.000Z" });
    unregister();
    expect(snapshots).toHaveLength(2);
    clock.reset();
    expect(snapshots).toHaveLength(2);
  });

  it("sends one snapshot per clock change, however many time controls are registered", () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    registry.register({ id: "clock", label: "App time (new)", kind: "time" });
    const unregisterOther = registry.register({ id: "other", label: "Other time", kind: "time" });
    const listener = vi.fn();
    api.subscribe(listener);
    clock.setOffset(HOUR);
    expect(listener).toHaveBeenCalledTimes(1);
    unregisterOther();
    listener.mockClear();
    clock.setOffset(2 * HOUR);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("builds each snapshot from its own clock change when an app listener moves the clock on", () => {
    const { clock, registry, api } = setup();
    clock.onChange((state) => {
      if (state.offset === 1) clock.setOffset(2);
    });
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const offsets: unknown[] = [];
    api.subscribe((snapshot) => offsets.push((snapshot.controls[0]!.state as { offset: number }).offset));
    clock.setOffset(1);
    expect(offsets).toEqual([1, 2]);
    expect(api.state("clock")).toMatchObject({ offset: 2 });
  });

  it("shows one instant of a running clock for every time control in a listing", () => {
    let real = START;
    const clock = new DevClock({ realNow: () => real++ });
    const registry = createDevControlsRegistry({ clock });
    registry.register({ id: "a", label: "A", kind: "time" });
    registry.register({ id: "b", label: "B", kind: "time" });
    const [a, b] = registry.api.list();
    expect(a!.state).toEqual(b!.state);
  });

  it("sends one snapshot for a run that sets the time and freezes the clock", async () => {
    const { registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" });
    const states: unknown[] = [];
    api.subscribe((snapshot) => states.push(snapshot.controls[0]!.state));
    await api.run("clock", { time: "17:00", frozen: true });
    // The clock change, then the run's log entry; never a frozen state at the old time.
    expect(states).toEqual([
      { time: "2026-03-06T22:00:00.000Z", offset: Date.UTC(2026, 2, 6, 22) - START, frozen: true },
      { time: "2026-03-06T22:00:00.000Z", offset: Date.UTC(2026, 2, 6, 22) - START, frozen: true },
    ]);
  });

  it("records a failing handler after the clock moved", async () => {
    const { clock, registry, api } = setup();
    registry.register({ id: "clock", label: "App time", kind: "time" }, () => {
      throw new Error("refetch failed");
    });
    const run = await api.run("clock", "17:00");
    expect(run).toMatchObject({ ok: false, error: "refetch failed" });
    expect(clock.now()).toBe(Date.UTC(2026, 2, 6, 22));
  });

  it.each([
    [{ options: [] }, /options must be an object/],
    [{ options: null }, /options must be an object/],
    [{ options: { presets: null } }, /presets must list/],
    [{ options: { presets: [], other: 1 } }, /options must be an object/],
    [{ options: { presets: "17:00" } }, /presets must list/],
    [{ options: { presets: Array.from({ length: 21 }, () => ({ label: "x", time: "17:00" })) } }, /presets must list/],
    [{ options: { presets: [{ label: "", time: "17:00" }] } }, /needs a non-empty label/],
    [{ options: { presets: [{ label: "Later", time: "5pm" }] } }, /needs a time/],
    [{ options: { presets: [{ label: "Later", time: 1 }] } }, /needs a time/],
    [{ initial: "17:00" }, /initial is only for/],
  ])("refuses an invalid time definition %#", (extra, message) => {
    const { registry, api } = setup();
    expect(() => registry.register({ id: "clock", label: "App time", kind: "time", ...extra } as never)).toThrow(message);
    expect(api.list()).toEqual([]);
  });
});
