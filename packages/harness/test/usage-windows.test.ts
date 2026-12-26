import { describe, expect, it } from "vitest";

import { normalizeRecord, usageWindows } from "../src/protocol.js";

const rate = (info: unknown) => ({ type: "rate_limit_event", rate_limit_info: info });
const unknown = { utilization: null, resetsAt: null, status: null };

describe("usageWindows", () => {
  it("merges current values without moving the window or clearing good data", () => {
    const raw = rate({
      unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1, status: "allowed" }, seven_day: { utilization: 10 } },
      rateLimitType: "five_hour", utilization: 0, resetsAt: null, status: "limited",
    });
    const windows = [
      { window: "five_hour", utilization: 0, resetsAt: "1970-01-01T00:00:01.000Z", status: "limited" },
      { ...unknown, window: "seven_day", utilization: 10 },
    ];
    expect(usageWindows("claude-code", raw)).toEqual(windows);
    expect(normalizeRecord("claude-code", raw)).toEqual({ events: [{ type: "rate_limit", payload: { windows } }], terminal: null });
    expect(usageWindows("codex", raw)).toEqual([]);
    expect(normalizeRecord("codex", raw).events).toEqual([{ type: "provider.event", payload: raw }]);
  });

  it("admits the first eight valid names and still updates a repeat", () => {
    const names = Array.from({ length: 9 }, (_, index) => "week_" + index);
    const unifiedWindows = { "Bad Name": {}, ["a".repeat(41)]: {}, ...Object.fromEntries(names.map((name) => [name, {}])) };
    const read = (rateLimitType: string) => usageWindows("claude-code", rate({ unifiedWindows, rateLimitType, utilization: 1 }));
    expect(read("extra").map(({ window }) => window)).toEqual(names.slice(0, 8));
    expect(read("week_0")[0]).toEqual({ ...unknown, window: "week_0", utilization: 1 });
  });

  it.each([
    [-1, 0, "Allowed"], [10.01, 32_503_680_000, "a".repeat(33)], [Infinity, -1, "with space"],
    [NaN, Infinity, "ok1"], ["0", "1", ""],
  ])("drops invalid fields independently", (utilization, resetsAt, status) => {
    const raw = rate({ rateLimitType: "day", utilization, resetsAt, status });
    expect(usageWindows("claude-code", raw)).toEqual([{ window: "day", ...unknown }]);
  });

  it("accepts the inclusive string limits and a reset just inside the upper bound", () => {
    const window = "a".repeat(40);
    const status = "_".repeat(32);
    const raw = rate({ rateLimitType: window, resetsAt: 32_503_679_999, status });
    expect(usageWindows("claude-code", raw)).toEqual([{ window, utilization: null, resetsAt: "2999-12-31T23:59:59.000Z", status }]);
  });

  it("falls back to native diagnostics when no window is usable", () => {
    const raw = rate({ rateLimitType: "invalid name", unifiedWindows: [] });
    expect(normalizeRecord("claude-code", raw).events).toEqual([{ type: "provider.event", payload: raw }]);
  });
});
