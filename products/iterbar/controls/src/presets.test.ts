import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDevControlsRegistry,
  DEV_CONTROLS_CONFIG_KEY,
  DevControlError,
  getDevControlsConfig,
  getDevControlsRegistry,
  setDevControlsConfig,
  type DevControlsConfig,
} from "./index.js";
import { normalizeDevControlsConfig } from "./presets.js";

const roleOptions = [{ id: "owner", label: "Owner" }, { id: "guest", label: "Guest" }];

function setup(config: Partial<DevControlsConfig>) {
  const normalized = normalizeDevControlsConfig(config);
  const registry = createDevControlsRegistry({ now: () => 0, config: () => normalized });
  const calls: string[] = [];
  registry.register({ id: "session.role", label: "Role", group: "Session", kind: "select", options: roleOptions }, (role) => {
    calls.push(`role:${role}`);
  });
  registry.register({ id: "network.offline", label: "Offline", group: "Network", kind: "toggle" }, (on) => {
    calls.push(`offline:${on}`);
  });
  registry.register({ id: "inbox.seed", label: "Seed", group: "Inbox", kind: "action" }, async (input) => {
    await Promise.resolve();
    calls.push(`seed:${JSON.stringify(input)}`);
    return { seeded: true };
  });
  registry.register({ id: "inbox.fail", label: "Fail", group: "Inbox", kind: "action" }, () => {
    throw new Error("the mock inbox is down");
  });
  return { registry, api: registry.api, calls };
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[DEV_CONTROLS_CONFIG_KEY];
  vi.restoreAllMocks();
});

describe("presets", () => {
  it("runs a preset's steps in order and reports each run", async () => {
    const { api, registry, calls } = setup({
      presets: [{
        id: "guest-offline",
        label: "Guest, offline",
        steps: [
          { control: "session.role", input: "guest" },
          { control: "inbox.seed", input: { asks: 2 } },
          { control: "network.offline", input: true },
        ],
      }],
    });
    expect(api.presets()).toEqual([expect.objectContaining({ id: "guest-offline", label: "Guest, offline" })]);
    const result = await api.runPreset("guest-offline");
    expect(calls).toEqual(["role:guest", 'seed:{"asks":2}', "offline:true"]);
    expect(result.ok).toBe(true);
    expect(result.stoppedAt).toBeUndefined();
    expect(result.runs.map((run) => [run.id, run.ok])).toEqual([["session.role", true], ["inbox.seed", true], ["network.offline", true]]);
    expect(result.runs[1]!.result).toEqual({ seeded: true });
    expect(registry.state("session.role")).toBe("guest");
    expect(registry.state("network.offline")).toBe(true);
  });

  it("stops at a step whose control is not registered and names it", async () => {
    const { api, calls } = setup({
      presets: [{ id: "p", label: "P", steps: [{ control: "session.role", input: "guest" }, { control: "missing" }, { control: "network.offline" }] }],
    });
    const result = await api.runPreset("p");
    expect(calls).toEqual(["role:guest"]);
    expect(result.ok).toBe(false);
    expect(result.runs).toHaveLength(1);
    expect(result.stoppedAt).toEqual({ index: 1, control: "missing", code: "unknown_control", error: expect.stringContaining('"missing"') });
  });

  it("stops at a step the control refuses", async () => {
    const { api, calls } = setup({
      presets: [{ id: "p", label: "P", steps: [{ control: "session.role", input: "admin" }, { control: "network.offline" }] }],
    });
    const result = await api.runPreset("p");
    expect(calls).toEqual([]);
    expect(result.stoppedAt).toMatchObject({ index: 0, control: "session.role", code: "invalid_option" });
  });

  it("stops at a step whose handler throws and keeps its log entry", async () => {
    const { api, registry, calls } = setup({
      presets: [{ id: "p", label: "P", steps: [{ control: "inbox.seed" }, { control: "inbox.fail" }, { control: "network.offline", input: true }] }],
    });
    const result = await api.runPreset("p");
    expect(calls).toEqual(["seed:undefined"]);
    expect(result.ok).toBe(false);
    expect(result.runs.map((run) => run.id)).toEqual(["inbox.seed", "inbox.fail"]);
    expect(result.stoppedAt).toEqual({ index: 1, control: "inbox.fail", error: "the mock inbox is down" });
    expect(registry.state("network.offline")).toBe(false);
    expect(registry.log().map((run) => run.id)).toEqual(["inbox.seed", "inbox.fail"]);
  });

  it("rejects an id the config does not list", async () => {
    const { api } = setup({ presets: [] });
    const error = await api.runPreset("nope").then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DevControlError);
    expect((error as DevControlError).code).toBe("unknown_preset");
  });
});

describe("group order and the shortcut", () => {
  it("lists the configured groups first and the others in the order they were registered", () => {
    const { api } = setup({ groups: ["Inbox", "Missing", "Session"], shortcut: "Mod+Shift+D" });
    expect(api.groups()).toEqual(["Inbox", "Session", "Network"]);
    expect(api.shortcut()).toBe("Mod+Shift+D");
  });

  it("keeps registration order without a config", () => {
    const { api } = setup({});
    expect(api.groups()).toEqual(["Session", "Network", "Inbox"]);
    expect(api.shortcut()).toBeNull();
    expect(api.presets()).toEqual([]);
  });
});

describe("the page's config", () => {
  it("reads the config the Vite plugin's client module sets", async () => {
    // What the plugin's client module runs before the bar mounts.
    Object.defineProperty(globalThis, Symbol.for("iterbar.controls.config.v1"), {
      value: { presets: [{ id: "p", label: "P", steps: [{ control: "page.act", input: 1 }] }], groups: ["B"], shortcut: "Alt+K" },
      configurable: true,
      writable: true,
    });
    const registry = getDevControlsRegistry();
    const handler = vi.fn();
    const unregister = registry.register({ id: "page.act", label: "Act", group: "A", kind: "action" }, handler);
    const unregisterB = registry.register({ id: "page.b", label: "B", group: "B", kind: "action" }, () => {});
    try {
      expect(registry.api.presets().map((preset) => preset.id)).toEqual(["p"]);
      expect(registry.api.groups()).toEqual(["B", "A"]);
      expect(registry.api.shortcut()).toBe("Alt+K");
      expect((await registry.api.runPreset("p")).ok).toBe(true);
      expect(handler).toHaveBeenCalledWith(1);
    } finally {
      unregister();
      unregisterB();
    }
  });

  it("sets a config by hand and refuses a malformed one", () => {
    setDevControlsConfig({ groups: ["Session"], shortcut: "Mod+D" });
    expect(getDevControlsConfig()).toEqual({ presets: [], groups: ["Session"], shortcut: "Mod+D" });
    expect(() => setDevControlsConfig({ presets: [{ id: "p", label: "P", steps: [{}] }] } as never)).toThrow(/step 0 needs a control/);
    expect(getDevControlsConfig().groups).toEqual(["Session"]);
  });

  it.each([false, "config", 3])("ignores a page config that is not an object (%j), reporting it once", async (raw) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    (globalThis as Record<symbol, unknown>)[DEV_CONTROLS_CONFIG_KEY] = raw;
    const { api } = getDevControlsRegistry();
    expect(api.presets()).toEqual([]);
    expect(api.shortcut()).toBeNull();
    expect(api.groups()).toEqual([]);
    expect((await api.runPreset("p").catch((reason: DevControlError) => reason) as DevControlError).code).toBe("unknown_preset");
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("reports alternating malformed primitives once each", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const raw of [Symbol.for("a"), 7, Symbol.for("a"), 7]) {
      (globalThis as Record<symbol, unknown>)[DEV_CONTROLS_CONFIG_KEY] = raw;
      expect(getDevControlsConfig().presets).toEqual([]);
    }
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("keeps the group names it checked", () => {
    let reads = 0;
    const groups: string[] = [];
    Object.defineProperty(groups, 0, { get: () => (reads++ === 0 ? "Session" : 42), enumerable: true });
    Object.defineProperty(groups, "length", { value: 1 });
    expect(normalizeDevControlsConfig({ groups }).groups).toEqual(["Session"]);
  });

  it("refuses holes in a hand-set config", () => {
    expect(() => setDevControlsConfig({ presets: [{ id: "p", label: "P", steps: new Array(1) }] })).toThrow(/step 0 needs a control/);
    // eslint-disable-next-line no-sparse-arrays
    expect(() => setDevControlsConfig({ presets: [, { id: "p", label: "P", steps: [] }] as never })).toThrow(/presets\[0\] needs an id/);
    expect(() => setDevControlsConfig({ groups: new Array(1) })).toThrow(/groups must be an array of strings/);
  });

  it("ignores a malformed page config with one console error", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    (globalThis as Record<symbol, unknown>)[DEV_CONTROLS_CONFIG_KEY] = { presets: "nope" };
    expect(getDevControlsConfig()).toEqual({ presets: [], groups: [], shortcut: null });
    expect(getDevControlsConfig().presets).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
