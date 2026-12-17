import { describe, expect, it, vi } from "vitest";
import {
  createDevControlsRegistry,
  DevControlError,
  validateDevControlDefinition,
  type DevControlDefinition,
} from "./index.js";
import { isIsoDate } from "./kinds.js";

function setup() {
  const registry = createDevControlsRegistry({ now: () => Date.UTC(2026, 0, 2) });
  return { registry, api: registry.api };
}

async function refusal(promise: Promise<unknown>): Promise<DevControlError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(DevControlError);
  return error as DevControlError;
}

function invalidDefinition(definition: unknown): string {
  try {
    validateDevControlDefinition(definition as DevControlDefinition);
  } catch (error) {
    expect((error as DevControlError).code).toBe("invalid_definition");
    return (error as Error).message;
  }
  throw new Error("expected the definition to be refused");
}

describe("number controls", () => {
  it("registers with its bounds and starts at initial, min or 0", () => {
    const { registry, api } = setup();
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 5000, step: 50, unit: "ms" }, initial: 200 }, () => {});
    registry.register({ id: "retries", label: "Retries", kind: "number", options: { min: 1, max: 5 } }, () => {});
    registry.register({ id: "any", label: "Any", kind: "number" }, () => {});
    registry.register({ id: "below", label: "Below", kind: "number", options: { max: -3 } }, () => {});

    expect(api.list()).toEqual([
      { id: "latency", label: "Latency", group: "General", kind: "number", bounds: { min: 0, max: 5000, step: 50, unit: "ms" }, state: 200 },
      { id: "retries", label: "Retries", group: "General", kind: "number", bounds: { min: 1, max: 5 }, state: 1 },
      { id: "any", label: "Any", group: "General", kind: "number", bounds: {}, state: 0 },
      { id: "below", label: "Below", group: "General", kind: "number", bounds: { max: -3 }, state: -3 },
    ]);
  });

  it("runs its handler with the number, then reads the new state", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 1000, step: 100 } }, handler);

    const run = await api.run("latency", 300);

    expect(handler).toHaveBeenCalledWith(300);
    expect(run).toMatchObject({ id: "latency", input: 300, ok: true });
    expect(api.state("latency")).toBe(300);
  });

  it("keeps its state when its handler throws", async () => {
    const { registry, api } = setup();
    registry.register({ id: "n", label: "N", kind: "number", initial: 2 }, () => {
      throw new Error("no");
    });

    expect(await api.run("n", 5)).toMatchObject({ ok: false, error: "no" });
    expect(api.state("n")).toBe(2);
  });

  it.each([
    ["below min", -100],
    ["above max", 1100],
    ["off the step", 150],
    ["a string", "300"],
    ["no input", undefined],
    ["not finite", null],
  ])("refuses input %s with invalid_input, without running", async (_name, input) => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 1000, step: 100 } }, handler);

    const error = await refusal(api.run("latency", input as never));

    expect(error.code).toBe("invalid_input");
    expect(handler).not.toHaveBeenCalled();
    expect(api.log()).toEqual([]);
    expect(api.state("latency")).toBe(0);
  });

  it("counts steps from min and allows decimal steps", async () => {
    const { registry, api } = setup();
    registry.register({ id: "odd", label: "Odd", kind: "number", options: { min: 1, step: 2 } }, () => {});
    registry.register({ id: "ratio", label: "Ratio", kind: "number", options: { min: 0, max: 1, step: 0.1 } }, () => {});

    await api.run("odd", 7);
    expect((await refusal(api.run("odd", 8))).code).toBe("invalid_input");
    await api.run("ratio", 0.3);
    expect(api.state("odd")).toBe(7);
    expect(api.state("ratio")).toBe(0.3);
  });

  it("refuses off-step values at large magnitudes and takes decimal steps from a large min", async () => {
    const { registry, api } = setup();
    registry.register({ id: "big", label: "Big", kind: "number", options: { step: 1 } }, () => {});
    registry.register({ id: "stamp", label: "Stamp", kind: "number", options: { step: 1000 } }, () => {});
    registry.register({ id: "fine", label: "Fine", kind: "number", options: { min: 1000, step: 0.00001 } }, () => {});
    registry.register({ id: "tenths", label: "Tenths", kind: "number", options: { min: 10000000.1, step: 0.1 } }, () => {});
    registry.register({ id: "micro", label: "Micro", kind: "number", options: { min: 10000000.1, step: 0.000001 } }, () => {});
    registry.register({ id: "tiny", label: "Tiny", kind: "number", options: { step: 1e-7 } }, () => {});

    expect((await refusal(api.run("big", 1000000000.5))).code).toBe("invalid_input");
    expect((await refusal(api.run("stamp", 1765929600500))).code).toBe("invalid_input");
    expect((await refusal(api.run("stamp", 1765929600000005))).code).toBe("invalid_input");
    registry.register({ id: "huge", label: "Huge", kind: "number", options: { step: 1e12 } }, () => {});
    expect((await refusal(api.run("huge", 1))).code).toBe("invalid_input");
    await api.run("huge", 3e12);
    await api.run("stamp", 1765929600000);
    await api.run("fine", 1000.00001);
    await api.run("tenths", 10000000.2);
    await api.run("micro", 10000000.100004);
    await api.run("tiny", 3e-7);
    expect((await refusal(api.run("tiny", 3.5e-7))).code).toBe("invalid_input");
    registry.register({ id: "sum", label: "Sum", kind: "number", options: { step: 0.1 }, initial: 48 * 0.1 }, () => {});
    let sum = 0;
    for (let i = 0; i < 100; i += 1) {
      sum += 0.1;
      await api.run("sum", sum);
    }
    expect(api.state("sum")).toBe(sum);
    expect((await refusal(api.run("micro", 10000000.1000045))).code).toBe("invalid_input");
    expect([api.state("stamp"), api.state("fine"), api.state("tenths")]).toEqual([1765929600000, 1000.00001, 10000000.2]);
  });

  it("keeps its state across a re-registration that still takes it, and resets when the bounds no longer do", async () => {
    const { registry, api } = setup();
    registry.register({ id: "n", label: "N", kind: "number", options: { max: 10 } }, () => {});
    await api.run("n", 8);

    registry.register({ id: "n", label: "N", kind: "number", options: { max: 20 } }, () => {});
    expect(api.state("n")).toBe(8);

    registry.register({ id: "n", label: "N", kind: "number", options: { max: 5 } }, () => {});
    expect(api.state("n")).toBe(0);
  });

  it.each([
    [{ options: { min: 5, max: 1 } }, "min must not be above max"],
    [{ options: { step: 0 } }, "step must be a positive number"],
    [{ options: { min: Number.NaN } }, "min must be a finite number"],
    [{ options: { unit: "" } }, "unit must be a non-empty string"],
    [{ options: { other: 1 } }, "only min, max, step and unit"],
    [{ options: [] }, "only min, max, step and unit"],
    [{ initial: 11, options: { max: 10 } }, "initial must be at most 10"],
    [{ initial: 3, options: { step: 2 } }, "initial must be 0 plus a multiple of 2"],
    [{ options: { max: -0.5, step: 1 } }, "it needs an initial value"],
  ])("refuses a definition with %j", (extra, problem) => {
    expect(invalidDefinition({ id: "n", label: "N", kind: "number", ...extra })).toContain(problem);
  });
});

describe("date controls", () => {
  it("registers with its bounds; its state is initial or null", () => {
    const { registry, api } = setup();
    registry.register({ id: "due", label: "Due", kind: "date", options: { min: "2026-01-01", max: "2026-12-31" }, initial: "2026-06-15" }, () => {});
    registry.register({ id: "any", label: "Any", kind: "date" }, () => {});

    expect(api.list()).toEqual([
      { id: "due", label: "Due", group: "General", kind: "date", bounds: { min: "2026-01-01", max: "2026-12-31" }, state: "2026-06-15" },
      { id: "any", label: "Any", group: "General", kind: "date", bounds: {}, state: null },
    ]);
  });

  it("runs its handler with the ISO date, then reads the new state", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "due", label: "Due", kind: "date", options: { min: "2026-01-01" } }, handler);

    expect(await api.run("due", "2026-02-28")).toMatchObject({ ok: true, input: "2026-02-28" });
    expect(handler).toHaveBeenCalledWith("2026-02-28");
    expect(api.state("due")).toBe("2026-02-28");
  });

  it.each([
    ["before min", "2025-12-31"],
    ["after max", "2027-01-01"],
    ["a date-time", "2026-03-01T00:00:00Z"],
    ["not ISO", "03/01/2026"],
    ["not a real day", "2026-02-30"],
    ["milliseconds", Date.UTC(2026, 2, 1)],
    ["no input", undefined],
  ])("refuses input %s with invalid_input, without running", async (_name, input) => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "due", label: "Due", kind: "date", options: { min: "2026-01-01", max: "2026-12-31" } }, handler);

    const error = await refusal(api.run("due", input as never));

    expect(error.code).toBe("invalid_input");
    expect(handler).not.toHaveBeenCalled();
    expect(api.state("due")).toBeNull();
  });

  it.each([
    [{ options: { min: "2026-1-1" } }, "min must be an ISO date"],
    [{ options: { max: "2026-02-29" } }, "max must be an ISO date"],
    [{ options: { min: "2026-02-01", max: "2026-01-01" } }, "min must not be after max"],
    [{ options: { step: 1 } }, "only min and max"],
    [{ initial: "2027-01-01", options: { max: "2026-12-31" } }, "initial must be on or before 2026-12-31"],
    [{ initial: "today" }, "initial must be an ISO date"],
  ])("refuses a definition with %j", (extra, problem) => {
    expect(invalidDefinition({ id: "d", label: "D", kind: "date", ...extra })).toContain(problem);
  });

  it("reads only real calendar dates in ISO form", () => {
    expect(isIsoDate("2024-02-29")).toBe(true);
    expect(isIsoDate("0001-01-01")).toBe(true);
    expect(isIsoDate("0000-02-29")).toBe(false);
    expect(isIsoDate("2023-02-29")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("20260101")).toBe(false);
    expect(isIsoDate("+002026-01-01")).toBe(false);
  });
});

describe("number and date runs take turns", () => {
  it("refuses a queued run the replacement's bounds no longer take", async () => {
    const { registry, api } = setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.register({ id: "n", label: "N", kind: "number", options: { max: 10 } }, () => held);
    const first = api.run("n", 4);
    const second = api.run("n", 9);
    registry.register({ id: "n", label: "N", kind: "number", options: { max: 5 } }, () => {});
    release();

    expect(await first).toMatchObject({ ok: true });
    expect((await refusal(second)).code).toBe("unknown_control");
    expect(api.state("n")).toBe(4);
  });
});
