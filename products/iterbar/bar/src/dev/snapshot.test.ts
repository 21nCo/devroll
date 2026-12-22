import { createDevControlsRegistry, DevClock, type DevControlsRegistry } from "@iterbar/controls";
import { DEV_STATE_ACTION_LIMIT, feedbackDraftSchema, SCHEMA_VERSION, type DevState } from "@iterbar/core";
import { describe, expect, it } from "vitest";
import type { DevControlsPageApi } from "./dev-sheet.js";
import { captureDevState, MAX_DEV_STATE_VALUE_BYTES } from "./snapshot.js";

const START = Date.parse("2026-11-03T10:00:00.000Z");

/**
 * A page's controls: an action, a select, a toggle, a number, a read-only value and a time control on a dev clock.
 * `seen` records what each handler was last called with, standing in for the page state the handlers drive.
 */
function page() {
  let tick = 0;
  const clock = new DevClock({ realNow: () => START });
  const registry = createDevControlsRegistry({ now: () => START + 1000 * tick++, clock, config: () => ({ presets: [], groups: [], shortcut: null }) });
  const seen: Record<string, unknown> = {};
  let seeded = 0;
  registry.register({ id: "seed", label: "Seed inbox", group: "Data", kind: "action" }, (input) => {
    seeded += (input as { count?: number } | undefined)?.count ?? 1;
    seen.seed = seeded;
  });
  registry.register({ id: "boom", label: "Fail", group: "Data", kind: "action" }, () => {
    throw new Error("test failure");
  });
  registry.register({
    id: "theme", label: "Theme", group: "Look", kind: "select",
    options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }], initial: "light",
  }, (value) => {
    seen.theme = value;
  });
  registry.register({ id: "compact", label: "Compact", group: "Look", kind: "toggle" }, (on) => {
    seen.compact = on;
  });
  registry.register({ id: "latency", label: "Latency", group: "Network", kind: "number", options: { min: 0, max: 5000, step: 50 }, initial: 0 }, (value) => {
    seen.latency = value;
  });
  registry.register({ id: "inbox.size", label: "Inbox size", group: "Data", kind: "value" }, (emit) => {
    emit({ unread: 2 });
  });
  registry.register({ id: "clock", label: "Clock", group: "Time", kind: "time" });
  return { registry, seen, clock };
}

const api = (registry: DevControlsRegistry) => registry.api as unknown as DevControlsPageApi;

function states(registry: DevControlsRegistry) {
  return registry.list().map(({ id, state }) => ({ id, state }));
}

describe("captureDevState", () => {
  it("is absent without a controls API or without controls", () => {
    expect(captureDevState(null)).toBeUndefined();
    const registry = createDevControlsRegistry({ config: () => ({ presets: [], groups: [], shortcut: null }) });
    expect(captureDevState(api(registry))).toBeUndefined();
    const unregister = registry.register({ id: "seed", label: "Seed", kind: "action" }, () => {});
    expect(captureDevState(api(registry))).toEqual({ controls: [{ id: "seed", kind: "action", state: null }], actions: [] });
    unregister();
    expect(captureDevState(api(registry))).toBeUndefined();
  });

  it("carries every control's state, the last 20 successful runs with who ran them, and the dev clock", async () => {
    const { registry } = page();
    await registry.run("clock", { time: "2026-11-01T09:00:00.000Z", frozen: true });
    await registry.run("boom");
    for (let count = 1; count <= 24; count += 1) await registry.run("seed", { count });
    await registry.run("theme", "dark");
    const latency = await registry.run("latency", 250);
    await registry.run("compact");

    const snapshot = captureDevState(api(registry), { ranByAgent: (seq) => seq === latency.seq })!;
    expect(snapshot.controls).toEqual([
      { id: "seed", kind: "action", state: null },
      { id: "boom", kind: "action", state: null },
      { id: "theme", kind: "select", state: "dark" },
      { id: "compact", kind: "toggle", state: true },
      { id: "latency", kind: "number", state: 250 },
      { id: "inbox.size", kind: "value", state: { unread: 2 } },
      { id: "clock", kind: "time", state: { time: "2026-11-01T09:00:00.000Z", offset: expect.any(Number), frozen: true } },
    ]);
    expect(snapshot.actions).toHaveLength(DEV_STATE_ACTION_LIMIT);
    // The failed run and the oldest successful ones are left out; the rest stay in order, oldest first.
    expect(snapshot.actions.map(({ id, input }) => [id, input])).toEqual([
      ...Array.from({ length: 17 }, (_, index) => ["seed", { count: index + 8 }]),
      ["theme", "dark"],
      ["latency", 250],
      ["compact", true],
    ]);
    expect(snapshot.actions.map(({ by }) => by)).toEqual([...Array<string>(18).fill("owner"), "agent", "owner"]);
    expect(snapshot.actions.every(({ at }) => !Number.isNaN(Date.parse(at)))).toBe(true);
    expect(snapshot.clock).toEqual({ now: "2026-11-01T09:00:00.000Z", offset: expect.any(Number), frozen: true });
    // The daemon takes it as part of a comment draft.
    const draft = {
      schemaVersion: SCHEMA_VERSION, kind: "comment", text: "The badge is wrong.", pageUrl: "http://localhost:5173/", target: null,
      activeVariants: [], screenshotUnavailableReason: null, evidenceWindow: null, devState: snapshot,
    };
    expect(feedbackDraftSchema.parse(draft).devState).toEqual(snapshot);
  });

  it("keeps a failed time run, which still moved the clock, and lists runs in the order they started", async () => {
    const { registry } = page();
    let release!: () => void;
    registry.register({ id: "travel", label: "Travel", group: "Time", kind: "time" }, () => {
      throw new Error("test failure");
    });
    registry.register({ id: "slow.clock", label: "Slow clock", group: "Time", kind: "time" }, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    await registry.run("travel", { time: "2026-10-01T08:00:00.000Z", frozen: true });
    // Started first, finished last: the seed in between sees the clock it moved.
    const slow = registry.run("slow.clock", { time: "2026-09-01T08:00:00.000Z", frozen: true });
    await registry.run("seed", { count: 1 });
    release();
    await slow;
    expect(registry.log().map(({ id, ok }) => [id, ok])).toEqual([["travel", false], ["seed", true], ["slow.clock", true]]);
    const snapshot = captureDevState(api(registry))!;
    expect(snapshot.actions.map(({ id }) => id)).toEqual(["travel", "slow.clock", "seed"]);
  });

  it.each([false, true])("keeps a time run from becoming a replacement action (failed=%s)", async (failed) => {
    const { registry } = page();
    registry.register({ id: "replaceable", label: "Clock", kind: "time" }, () => {
      if (failed) throw new Error("test failure");
    });
    const run = await registry.run("replaceable", { time: START + 3_600_000, frozen: true });
    expect(run.ok).toBe(!failed);
    registry.register({ id: "replaceable", label: "Seed", kind: "action" }, () => {});
    expect(captureDevState(api(registry))!.actions).toEqual([]);
  });

  it("keeps a clock move whose control has unregistered, and the actions that read the moved clock", async () => {
    const { registry } = page();
    const unregister = registry.register({ id: "travel", label: "Travel", kind: "time" });
    await registry.run("travel", { time: START + 3_600_000, frozen: true });
    await registry.run("seed", { count: 1 });
    unregister();
    expect(captureDevState(api(registry))!.actions.map(({ id }) => id)).toEqual(["travel", "seed"]);
  });

  it("replays a reset as a reset and a no-op freeze with its input, not as a time", async () => {
    const { registry } = page();
    await registry.run("clock", { time: START + 3_600_000, frozen: false });
    await registry.run("clock", { frozen: false });
    await registry.run("clock");
    const { actions } = captureDevState(api(registry))!;
    expect(actions.map(({ id, input }) => [id, input])).toEqual([
      ["clock", { time: START + 3_600_000, frozen: false }],
      ["clock", { frozen: false }],
      ["clock", undefined],
    ]);
  });

  it.each([false, true])("gives a failed time run of a removed control a slot only when it changed the clock (reset=%s)", async (reset) => {
    const { registry, clock } = page();
    const unregister = registry.register({ id: "travel", label: "Travel", kind: "time" }, () => {
      throw new Error("test failure");
    });
    const input = reset ? undefined : { frozen: false };
    for (let count = 1; count <= DEV_STATE_ACTION_LIMIT - 1; count += 1) await registry.run("seed", { count });
    clock.update({ time: START + 3_600_000, frozen: true });
    expect(await registry.run("travel", input)).toMatchObject({ ok: false, clockChanged: true });
    // The clock is as asked now, so these runs change nothing.
    for (let count = 0; count < 3; count += 1) {
      expect(await registry.run("travel", input)).toMatchObject({ ok: false, clockChanged: false });
    }
    unregister();

    const { actions } = captureDevState(api(registry))!;
    expect(actions.map(({ id, input: given }) => [id, given])).toEqual([
      ...Array.from({ length: DEV_STATE_ACTION_LIMIT - 1 }, (_, index) => ["seed", { count: index + 1 }]),
      ["travel", input],
    ]);
  });

  it("leaves out a removed control's failed run that changed nothing while another control moved the clock", async () => {
    const { registry } = page();
    let fail!: (error: Error) => void;
    const unregister = registry.register({ id: "travel", label: "Travel", kind: "time" }, () => new Promise<void>((_, reject) => {
      fail = reject;
    }));
    const waiting = registry.run("travel", { frozen: false });
    await registry.run("clock", { time: START + 3_600_000, frozen: true });
    fail(new Error("test failure"));
    expect(await waiting).toMatchObject({ ok: false, clockChanged: false });
    unregister();
    expect(captureDevState(api(registry))!.actions.map(({ id }) => id)).toEqual(["clock"]);
  });

  it("keeps a failed time run whose handler moved the clock, also when another control moved it before the failure", async () => {
    const { registry, clock } = page();
    let fail!: (error: Error) => void;
    registry.register({ id: "travel", label: "Travel", kind: "time" }, () => {
      clock.setTime(START + 3_600_000);
      return new Promise<void>((_, reject) => {
        fail = reject;
      });
    });
    const waiting = registry.run("travel", { frozen: false });
    await registry.run("seed");
    await registry.run("clock", START + 7_200_000);
    fail(new Error("test failure"));
    expect((await waiting).ok).toBe(false);
    expect(captureDevState(api(registry))!.actions.map(({ id }) => id)).toEqual(["travel", "seed", "clock"]);
  });

  it("keeps a failed run of a time control from an older registry, which does not say whether the clock changed", async () => {
    const { registry } = page();
    registry.register({ id: "travel", label: "Travel", kind: "time" }, () => {
      throw new Error("test failure");
    });
    const { seq, id, time, ok } = await registry.run("travel", "17:00");
    const older = { list: () => registry.list(), log: () => [{ seq, id, time, ok, input: "17:00" }] } as unknown as DevControlsPageApi;
    // Its time of day is carried as it was typed.
    expect(captureDevState(older)!.actions.map((action) => [action.id, action.input])).toEqual([["travel", "17:00"]]);
  });

  it("keeps a reset from becoming a replacement action", async () => {
    const { registry } = page();
    registry.register({ id: "replaceable", label: "Clock", kind: "time" });
    await registry.run("replaceable");
    registry.register({ id: "replaceable", label: "Seed", kind: "action" }, () => {});
    expect(captureDevState(api(registry))!.actions).toEqual([]);
  });

  it("holds states and inputs only: no handler code, no page data and no oversized values", async () => {
    const { registry } = page();
    const big = "x".repeat(MAX_DEV_STATE_VALUE_BYTES + 10);
    await registry.run("seed", { count: 1, note: big });
    const snapshot = captureDevState(api(registry))!;
    expect(snapshot.actions[0]!.input).toEqual({ "iterbar.truncated": true, bytes: expect.any(Number) });
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain("seeded");
    expect(text).not.toContain("Seed inbox");
    expect(Object.keys(snapshot.controls[0]!)).toEqual(["id", "kind", "state"]);
  });

  it("leaves out a control of a kind it does not know and a run without a time, and never throws", () => {
    const fake: DevControlsPageApi = {
      list: () => [
        { id: "speed", label: "Speed", group: "General", kind: "slider", state: 3 },
        { id: "theme", label: "Theme", group: "General", kind: "select", state: "dark" },
      ],
      log: () => [{ seq: 1, id: "theme", input: "dark", ok: true }, { seq: 2, id: "theme", input: "dark", ok: true, time: "2026-11-03T10:00:00.000Z" }],
      run: () => Promise.reject(new Error("unused")),
      subscribe: () => () => {},
      presets: () => [],
      runPreset: () => Promise.reject(new Error("unused")),
      groups: () => [],
      shortcut: () => null,
    };
    expect(captureDevState(fake)).toEqual({
      controls: [{ id: "theme", kind: "select", state: "dark" }],
      actions: [{ id: "theme", input: "dark", at: "2026-11-03T10:00:00.000Z", by: "owner" }],
    });
    expect(captureDevState({ ...fake, list: () => { throw new Error("broken page"); } })).toBeUndefined();
  });
});

describe("replaying a snapshot", () => {
  /** Replays a snapshot as an agent would with `run_control`: every action in order, skipping read-only values. */
  async function replay(registry: DevControlsRegistry, snapshot: DevState): Promise<void> {
    for (const action of snapshot.actions) {
      const run = await registry.run(action.id, action.input);
      expect(run.ok, action.id).toBe(true);
    }
  }

  it("replays actions at their own clock time when a second time control only has a failed run that changed nothing", async () => {
    function setup(fails: boolean) {
      const clock = new DevClock({ realNow: () => START });
      const registry = createDevControlsRegistry({ now: () => START, clock });
      const seededAt: number[] = [];
      registry.register({ id: "seed", label: "Seed", kind: "action" }, () => {
        seededAt.push(clock.now());
      });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      registry.register({ id: "travel", label: "Travel", kind: "time" }, () => {
        if (fails) throw new Error("test failure");
      });
      return { registry, seededAt };
    }

    const source = setup(true);
    await source.registry.run("seed");
    await source.registry.run("clock", { time: START + 3_600_000, frozen: true });
    expect(await source.registry.run("travel", { frozen: true })).toMatchObject({ ok: false, clockChanged: false });
    const snapshot = captureDevState(api(source.registry))!;

    const fresh = setup(false);
    // As the skill says: a time control without a run in the actions is first set to the snapshot's clock.
    for (const { id, kind, state } of snapshot.controls) {
      if (kind !== "time" || snapshot.actions.some((action) => action.id === id)) continue;
      const { time, frozen } = state as { time: number; frozen: boolean };
      await fresh.registry.run(id, { time, frozen });
    }
    await replay(fresh.registry, snapshot);
    expect(source.seededAt).toEqual([START]);
    expect(fresh.seededAt).toEqual(source.seededAt);
  });

  it("replays same-millisecond runs in start order when a clock handler finishes last", async () => {
    function setup() {
      const clock = new DevClock({ realNow: () => START });
      const registry = createDevControlsRegistry({ now: () => START, clock });
      const seededAt: number[] = [];
      registry.register({ id: "seed", label: "Seed", kind: "action" }, () => {
        seededAt.push(clock.now());
      });
      return { registry, seededAt };
    }

    const source = setup();
    let finishClock!: () => void;
    source.registry.register({ id: "clock", label: "Clock", kind: "time" }, () => new Promise<void>((resolve) => {
      finishClock = resolve;
    }));
    const target = START + 3_600_000;
    const move = source.registry.run("clock", { time: target, frozen: true });
    await source.registry.run("seed");
    finishClock();
    await move;

    expect(source.registry.log().map(({ id, seq, startSeq }) => [id, seq, startSeq]))
      .toEqual([["seed", 1, 2], ["clock", 2, 1]]);
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ id, at }) => [id, at])).toEqual([
      ["clock", new Date(START).toISOString()],
      ["seed", new Date(START).toISOString()],
    ]);

    const fresh = setup();
    fresh.registry.register({ id: "clock", label: "Clock", kind: "time" });
    await replay(fresh.registry, snapshot);
    expect(source.seededAt).toEqual([target]);
    expect(fresh.seededAt).toEqual(source.seededAt);
  });

  it.each([false, true])("replays a time of day on a later date with frozen=%s", async (frozen) => {
    function setup(realTime: number) {
      const clock = new DevClock({ realNow: () => realTime });
      const registry = createDevControlsRegistry({ now: () => realTime, clock });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      return { clock, registry };
    }

    const source = setup(START);
    if (frozen) source.clock.freeze();
    const run = await source.registry.run("clock", "17:00");
    const target = new Date(START).setHours(17, 0, 0, 0);
    expect(run.input).toBe("17:00");
    expect(source.clock.now()).toBe(target);
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions[0]!.input).toEqual(target);

    // The app sets its clock up the same way on the fresh page.
    const fresh = setup(START + 86_400_000);
    if (frozen) fresh.clock.freeze();
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.state()).toMatchObject({ time: target, frozen });
  });

  it("preserves setTime dispatch on replay for bare time moves when running or after a logged freeze", async () => {
    class SyncedClock extends DevClock {
      readonly synced: Array<[number, boolean]> = [];
      readonly ops: string[] = [];

      override setTime(time: Parameters<DevClock["setTime"]>[0]): void {
        this.ops.push("setTime");
        super.setTime(time);
        this.synced.push([this.now(), this.state().frozen]);
      }

      override update(changes: Parameters<DevClock["update"]>[0]): void {
        this.ops.push("update");
        super.update(changes);
      }

      override reset(): void {
        this.ops.push("reset");
        super.reset();
      }
    }

    function setup(realTime: number) {
      let tick = 0;
      const clock = new SyncedClock({ realNow: () => realTime });
      const registry = createDevControlsRegistry({ now: () => realTime + 1000 * tick++, clock });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      return { clock, registry };
    }

    const source = setup(START);
    await source.registry.run("clock", "17:00");
    await source.registry.run("clock", { frozen: true });
    await source.registry.run("clock", "18:00");
    await source.registry.run("clock");
    await source.registry.run("clock", "19:00");

    const at17 = new Date(START).setHours(17, 0, 0, 0);
    const at18 = new Date(START).setHours(18, 0, 0, 0);
    const at19 = new Date(START).setHours(19, 0, 0, 0);
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ input }) => input)).toEqual([
      at17,
      { frozen: true },
      at18,
      undefined,
      at19,
    ]);

    const fresh = setup(START + 86_400_000);
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.ops).toEqual(source.clock.ops);
    expect(fresh.clock.synced).toEqual([[at17, false], [at18, true], [at19, false]]);
    expect(fresh.clock.state()).toMatchObject({ time: at19, frozen: false });
  });

  it.each([false, true])("replays a bare move through a setTime override exactly once when the app starts frozen=%s", async (startsFrozen) => {
    const HOUR = 3_600_000;
    /** An app clock whose setTime moves every target an hour on, and records each call. */
    class ShiftedClock extends DevClock {
      readonly calls: Array<[string, unknown]> = [];

      override setTime(time: Parameters<DevClock["setTime"]>[0]): void {
        this.calls.push(["setTime", time]);
        super.setTime(Number(time) + HOUR);
      }

      override update(changes: Parameters<DevClock["update"]>[0]): void {
        this.calls.push(["update", changes]);
        super.update(changes);
      }
    }

    function setup(realTime: number) {
      const clock = new ShiftedClock({ realNow: () => realTime });
      if (startsFrozen) clock.freeze();
      const registry = createDevControlsRegistry({ now: () => realTime, clock });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      return { clock, registry };
    }

    const source = setup(START);
    const target = START + 2 * HOUR;
    await source.registry.run("clock", target);
    expect(source.clock.state()).toMatchObject({ time: target + HOUR, frozen: startsFrozen });
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ input }) => input)).toEqual([target]);

    const fresh = setup(START + 86_400_000);
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.calls).toEqual(source.clock.calls);
    expect(fresh.clock.state()).toMatchObject({ time: target + HOUR, frozen: startsFrozen });
  });

  it("replays an object move with its time resolved and its other settings as given", async () => {
    function setup(realTime: number) {
      const clock = new DevClock({ realNow: () => realTime });
      const registry = createDevControlsRegistry({ now: () => realTime, clock });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      return { clock, registry };
    }

    const source = setup(START);
    await source.registry.run("clock", { time: "17:00", frozen: true });
    const target = new Date(START).setHours(17, 0, 0, 0);
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ input }) => input)).toEqual([{ time: target, frozen: true }]);

    const fresh = setup(START + 86_400_000);
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.state()).toMatchObject({ time: target, frozen: true });
  });

  it("replays a reset through a reset override even when it calls super.update", async () => {
    const BASELINE = Date.parse("2026-10-15T09:00:00.000Z");
    /** An app clock whose reset restores an app-specific baseline through super.update and syncs state. */
    class BaselineClock extends DevClock {
      readonly calls: Array<[string, unknown]> = [];
      resets = 0;

      override reset(): void {
        this.calls.push(["reset", undefined]);
        this.resets += 1;
        super.update({ time: BASELINE, frozen: false });
      }

      override update(changes: Parameters<DevClock["update"]>[0]): void {
        this.calls.push(["update", changes]);
        super.update(changes);
      }
    }

    function setup(realTime: number) {
      let tick = 0;
      const clock = new BaselineClock({ realNow: () => realTime });
      const registry = createDevControlsRegistry({ now: () => realTime + 1000 * tick++, clock });
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      return { clock, registry };
    }

    const source = setup(START);
    await source.registry.run("clock", "17:00");
    const resetRun = await source.registry.run("clock");
    expect(resetRun.appliedTime).toEqual({ time: BASELINE, frozen: false });
    const at17 = new Date(START).setHours(17, 0, 0, 0);
    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ input }) => input)).toEqual([at17, undefined]);

    const fresh = setup(START + 86_400_000);
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.calls).toEqual(source.clock.calls);
    expect(fresh.clock.resets).toBe(1);
    expect(fresh.clock.state()).toMatchObject({ time: BASELINE, frozen: false });
  });

  it("replays freeze-only and unfreeze-only runs without injecting a target time", async () => {
    const HOUR = 3_600_000;
    /** An app clock whose update override shifts explicit target times but leaves freeze-only calls alone. */
    class TargetShiftingClock extends DevClock {
      readonly calls: Array<[string, unknown]> = [];

      override update(changes: Parameters<DevClock["update"]>[0]): void {
        this.calls.push(["update", changes]);
        super.update(changes.time === undefined ? changes : { ...changes, time: Number(changes.time) + HOUR });
      }
    }

    function setup(realTime: number) {
      let tick = 0;
      const clock = new TargetShiftingClock({ realNow: () => realTime });
      const registry = createDevControlsRegistry({ now: () => realTime + 1000 * tick++, clock });
      const seededAt: number[] = [];
      registry.register({ id: "clock", label: "Clock", kind: "time" });
      registry.register({ id: "seed", label: "Seed", kind: "action" }, () => {
        seededAt.push(clock.now());
      });
      return { clock, registry, seededAt };
    }

    const source = setup(START);
    const target = START + 2 * HOUR;
    await source.registry.run("clock", { time: target, frozen: false });
    const freezeRun = await source.registry.run("clock", { frozen: true });
    await source.registry.run("seed");
    const unfreezeRun = await source.registry.run("clock", { frozen: false });
    await source.registry.run("seed");
    expect(freezeRun.appliedTime).toEqual({ time: target + HOUR, frozen: true });
    expect(unfreezeRun.appliedTime).toEqual({ time: target + HOUR, frozen: false });

    const snapshot = captureDevState(api(source.registry))!;
    expect(snapshot.actions.map(({ id, input }) => [id, input])).toEqual([
      ["clock", { time: target, frozen: false }],
      ["clock", { frozen: true }],
      ["seed", undefined],
      ["clock", { frozen: false }],
      ["seed", undefined],
    ]);

    const fresh = setup(START + 86_400_000);
    await replay(fresh.registry, snapshot);
    expect(fresh.clock.calls).toEqual(source.clock.calls);
    expect(fresh.seededAt).toEqual(source.seededAt);
    expect(fresh.clock.state()).toMatchObject({ time: target + HOUR, frozen: false });
  });

  it("reaches the same control states on a fresh page", async () => {
    const before = page();
    await before.registry.run("theme", "dark");
    await before.registry.run("seed", { count: 2 });
    await before.registry.run("latency", 500);
    await before.registry.run("compact");
    await before.registry.run("clock", { time: "2026-12-24T18:00:00.000Z", frozen: true });
    await before.registry.run("seed", { count: 3 });
    const snapshot = captureDevState(api(before.registry))!;

    const after = page();
    expect(states(after.registry)).not.toEqual(states(before.registry));
    await replay(after.registry, snapshot);
    expect(states(after.registry)).toEqual(states(before.registry));
    expect(after.seen).toEqual(before.seen);
    expect(captureDevState(api(after.registry))!.controls).toEqual(snapshot.controls);
  });
});
