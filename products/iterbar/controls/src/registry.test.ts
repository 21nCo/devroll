import { PAGE_API_GLOBAL, readPageApi } from "@iterbar/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_LOG_LIMIT,
  createDevControlsRegistry,
  DevControlError,
  getDevControlsRegistry,
  installControlsApi,
  MAX_DEV_CONTROLS,
  registerDevControl,
  type DevControlRun,
  type DevControlsApi,
  type DevControlsSnapshot,
  type JsonValue,
} from "./index.js";

const FIXED_TIME = Date.UTC(2026, 0, 2, 3, 4, 5);

function setup() {
  const registry = createDevControlsRegistry({ now: () => FIXED_TIME });
  return { registry, api: registry.api };
}

const roleOptions = [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }];

async function rejection(promise: Promise<unknown>): Promise<DevControlError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(DevControlError);
  return error as DevControlError;
}

describe("registering controls", () => {
  it("lists each kind with its group and current state", () => {
    const { registry, api } = setup();
    registry.register({ id: "inbox.add", label: "+ Ask (mock)", group: "Inbox", kind: "action" }, () => {});
    registry.register({ id: "role", label: "Role", group: "Session", kind: "select", options: roleOptions, initial: "viewer" }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle", initial: true }, () => {});
    registry.register({ id: "count", label: "Count", group: "Inbox", kind: "value" }, (emit) => emit(3));

    expect(api.list()).toEqual([
      { id: "inbox.add", label: "+ Ask (mock)", group: "Inbox", kind: "action", state: null },
      { id: "role", label: "Role", group: "Session", kind: "select", options: roleOptions, state: "viewer" },
      { id: "offline", label: "Offline", group: "General", kind: "toggle", state: true },
      { id: "count", label: "Count", group: "Inbox", kind: "value", state: 3 },
    ]);
    expect(api.state("role")).toBe("viewer");
    expect(JSON.parse(JSON.stringify(api.list()))).toEqual(api.list());
  });

  it("defaults a select to its first option and a toggle to off", () => {
    const { registry, api } = setup();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    expect(api.state("role")).toBe("owner");
    expect(api.state("offline")).toBe(false);
  });

  it.each([
    [{ id: "", label: "x", kind: "action" }, /id must be/],
    [{ id: "bad id", label: "x", kind: "action" }, /id must be/],
    [{ id: "a", label: " ", kind: "action" }, /label must be/],
    [{ id: "a", label: "x", kind: "clock" }, /kind must be one of/],
    [{ id: "a", label: "x", kind: "select", options: [] }, /options must list/],
    [{ id: "a", label: "x", kind: "select", options: [{ id: "o", label: "O" }, { id: "o", label: "P" }] }, /declared twice/],
    [{ id: "a", label: "x", kind: "select", options: roleOptions, initial: "admin" }, /initial must be/],
    [{ id: "a", label: "x", kind: "toggle", initial: "yes" }, /initial must be a boolean/],
    [{ id: "a", label: "x", kind: "action", options: roleOptions }, /only for select/],
    [{ id: "a", label: "x", group: "", kind: "action" }, /group must be/],
  ])("refuses an invalid definition %#", (definition, message) => {
    const { registry, api } = setup();
    expect(() => registry.register(definition as never, () => {})).toThrow(message);
    expect(api.list()).toEqual([]);
  });

  it("refuses a handler that is not a function", () => {
    const { registry } = setup();
    expect(() => registry.register({ id: "a", label: "A", kind: "action" }, "run" as never))
      .toThrow(expect.objectContaining({ code: "invalid_definition" }));
  });

  it("caps the number of controls on a page", () => {
    const { registry } = setup();
    for (let index = 0; index < MAX_DEV_CONTROLS; index += 1) {
      registry.register({ id: `c${index}`, label: "C", kind: "action" }, () => {});
    }
    expect(() => registry.register({ id: "one-more", label: "C", kind: "action" }, () => {}))
      .toThrow(expect.objectContaining({ code: "too_many_controls" }));
    // Replacing an existing id is still allowed at the cap.
    expect(() => registry.register({ id: "c0", label: "C again", kind: "action" }, () => {})).not.toThrow();
  });

  it("copies definitions, so later changes to the caller's objects do not reach the registry", () => {
    const { registry, api } = setup();
    const options = [{ id: "a", label: "A" }];
    registry.register({ id: "pick", label: "Pick", kind: "select", options }, () => {});
    options[0]!.label = "Changed";
    options.push({ id: "b", label: "B" });
    expect(api.list()[0]!.options).toEqual([{ id: "a", label: "A" }]);
  });
});

describe("running controls", () => {
  it("runs an action with its input and records the result", async () => {
    const { registry, api } = setup();
    const handler = vi.fn((input: JsonValue | undefined) => ({ added: input }));
    registry.register({ id: "inbox.add", label: "+ Ask (mock)", kind: "action" }, handler);

    const entry = await api.run("inbox.add", { title: "Test ask" });

    expect(handler).toHaveBeenCalledWith({ title: "Test ask" });
    expect(entry).toEqual({
      seq: 1, startSeq: 1, id: "inbox.add", input: { title: "Test ask" }, time: new Date(FIXED_TIME).toISOString(),
      ok: true, result: { added: { title: "Test ask" } },
    });
    expect(api.log()).toEqual([entry]);
    expect(api.state("inbox.add")).toBeNull();
  });

  it("waits for an async handler and leaves out a result that is not JSON", async () => {
    const { registry, api } = setup();
    registry.register({ id: "slow", label: "Slow", kind: "action" }, async () => new Map());
    const entry = await api.run("slow");
    expect(entry).toEqual({ seq: 1, startSeq: 1, id: "slow", time: new Date(FIXED_TIME).toISOString(), ok: true });
  });

  it("chooses a select option", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, handler);
    const entry = await api.run("role", "viewer");
    expect(handler).toHaveBeenCalledWith("viewer");
    expect(entry).toMatchObject({ id: "role", input: "viewer", ok: true });
    expect(api.state("role")).toBe("viewer");
  });

  it("flips a toggle without input and sets it with a boolean", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, handler);
    await api.run("offline");
    expect(api.state("offline")).toBe(true);
    await api.run("offline");
    expect(api.state("offline")).toBe(false);
    await api.run("offline", false);
    expect(api.state("offline")).toBe(false);
    expect(handler.mock.calls).toEqual([[true], [false], [false]]);
    expect(api.log().map((entry) => entry.input)).toEqual([true, false, false]);
  });

  it("follows a value source", () => {
    const { registry, api } = setup();
    let emit: (value: JsonValue) => void = () => {};
    const stop = vi.fn();
    registry.register({ id: "count", label: "Count", kind: "value" }, (next) => {
      emit = next;
      return stop;
    });
    expect(api.state("count")).toBeNull();
    emit(2);
    expect(api.state("count")).toBe(2);
    emit({ unread: 5 });
    expect(api.state("count")).toEqual({ unread: 5 });
    expect(() => emit(Number.NaN)).toThrow(TypeError);
    expect(api.state("count")).toEqual({ unread: 5 });
    expect(stop).not.toHaveBeenCalled();
  });

  it("keeps a value's state apart from the emitted object", () => {
    const { registry, api } = setup();
    const value = { unread: 1 };
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => emit(value));
    value.unread = 9;
    expect(api.state("count")).toEqual({ unread: 1 });
  });

  it("refuses an unknown id", async () => {
    const { api } = setup();
    expect((await rejection(api.run("missing"))).code).toBe("unknown_control");
    expect(() => api.state("missing")).toThrow(expect.objectContaining({ code: "unknown_control" }));
    expect(api.log()).toEqual([]);
  });

  it("refuses an option the select does not declare, without running it", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, handler);
    expect((await rejection(api.run("role", "admin"))).code).toBe("invalid_option");
    expect((await rejection(api.run("role"))).code).toBe("invalid_option");
    expect(handler).not.toHaveBeenCalled();
    expect(api.state("role")).toBe("owner");
    expect(api.log()).toEqual([]);
  });

  it("refuses to run a value control", async () => {
    const { registry, api } = setup();
    registry.register({ id: "count", label: "Count", kind: "value" }, () => {});
    expect((await rejection(api.run("count", 1))).code).toBe("not_runnable");
    expect(api.log()).toEqual([]);
  });

  it("refuses input that is not JSON, or a toggle input that is not a boolean", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "act", label: "Act", kind: "action" }, handler);
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, handler);
    expect((await rejection(api.run("act", (() => 1) as never))).code).toBe("invalid_input");
    expect((await rejection(api.run("offline", "on"))).code).toBe("invalid_input");
    expect(handler).not.toHaveBeenCalled();
  });

  it("records a throwing handler's error in the action log without breaking the registry", async () => {
    const { registry, api } = setup();
    registry.register({ id: "boom", label: "Boom", kind: "action" }, () => {
      throw new Error("mock failure");
    });
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, async () => {
      throw new Error("toggle failed");
    });
    registry.register({ id: "fine", label: "Fine", kind: "action" }, () => "ok");

    expect(await api.run("boom", 1)).toMatchObject({ seq: 1, id: "boom", input: 1, ok: false, error: "mock failure" });
    expect(await api.run("offline")).toMatchObject({ seq: 2, id: "offline", input: true, ok: false, error: "toggle failed" });
    expect(api.state("offline")).toBe(false);
    expect(await api.run("fine")).toMatchObject({ seq: 3, ok: true, result: "ok" });
    expect(api.list().map((control) => control.id)).toEqual(["boom", "offline", "fine"]);
    expect(api.log().map((entry) => entry.ok)).toEqual([false, false, true]);
  });

  it("keeps the last 50 runs", async () => {
    const { registry, api } = setup();
    registry.register({ id: "act", label: "Act", kind: "action" }, () => {});
    for (let index = 0; index < ACTION_LOG_LIMIT + 5; index += 1) await api.run("act", index);
    const log = api.log();
    expect(log).toHaveLength(ACTION_LOG_LIMIT);
    expect(log[0]).toMatchObject({ seq: 6, input: 5 });
    expect(log.at(-1)).toMatchObject({ seq: ACTION_LOG_LIMIT + 5, input: ACTION_LOG_LIMIT + 4 });
  });
});

describe("setting control state", () => {
  it("publishes one snapshot for each changed select or toggle without running either handler", () => {
    const { registry, api } = setup();
    const selectHandler = vi.fn();
    const toggleHandler = vi.fn();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, selectHandler);
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, toggleHandler);
    const snapshots: DevControlsSnapshot[] = [];
    api.subscribe((snapshot) => snapshots.push(snapshot));

    registry.setState("role", "viewer");
    registry.setState("offline", true);
    registry.setState("offline", true);

    expect(snapshots.map(({ controls }) => controls.map(({ state }) => state))).toEqual([
      ["viewer", false], ["viewer", true],
    ]);
    expect(api.state("role")).toBe("viewer");
    expect(api.state("offline")).toBe(true);
    expect(selectHandler).not.toHaveBeenCalled();
    expect(toggleHandler).not.toHaveBeenCalled();
    expect(api.log()).toEqual([]);
  });

  it("refuses invalid updates without changing state or publishing", () => {
    const { registry, api } = setup();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => emit(3));
    const listener = vi.fn();
    api.subscribe(listener);
    const before = registry.getSnapshot();

    expect(() => registry.setState("missing", true)).toThrow(expect.objectContaining({ code: "unknown_control" }));
    expect(() => registry.setState("count", 4)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(() => registry.setState("role", "admin")).toThrow(expect.objectContaining({ code: "invalid_option" }));
    expect(() => registry.setState("offline", "on")).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(() => registry.setState("offline", undefined as never)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(() => registry.setState("role", Number.NaN)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(registry.getSnapshot()).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it("preserves valid set states across replacement and unregister/register", () => {
    const { registry, api } = setup();
    const select = { id: "role", label: "Role", kind: "select", options: roleOptions } as const;
    const toggle = { id: "offline", label: "Offline", kind: "toggle" } as const;
    registry.register(select, () => {});
    const off = registry.register(toggle, () => {});
    registry.setState("role", "viewer");
    registry.setState("offline", true);

    registry.register(select, () => {});
    off();
    registry.register(toggle, () => {});
    expect(api.state("role")).toBe("viewer");
    expect(api.state("offline")).toBe(true);

    registry.register({ ...select, options: roleOptions.slice(0, 1) }, () => {});
    expect(api.state("role")).toBe("owner");
  });
});

describe("replacing and unregistering", () => {
  it("replaces the first registration when the same id registers again", async () => {
    const { registry, api } = setup();
    const first = vi.fn(() => "first");
    const second = vi.fn(() => "second");
    const unregisterFirst = registry.register({ id: "act", label: "Act", kind: "action" }, first);
    registry.register({ id: "act", label: "Act v2", group: "New", kind: "action" }, second);

    expect(api.list()).toEqual([{ id: "act", label: "Act v2", group: "New", kind: "action", state: null }]);
    expect(await api.run("act")).toMatchObject({ result: "second" });
    expect(first).not.toHaveBeenCalled();

    // The first registration's unregister function no longer removes the control.
    unregisterFirst();
    expect(api.list()).toHaveLength(1);
  });

  it("keeps a select's choice and a toggle's setting across a hot update when still valid", async () => {
    const { registry, api } = setup();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    await api.run("role", "viewer");
    await api.run("offline");

    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    expect(api.state("role")).toBe("viewer");
    expect(api.state("offline")).toBe(true);

    registry.register({ id: "role", label: "Role", kind: "select", options: [{ id: "admin", label: "Admin" }] }, () => {});
    expect(api.state("role")).toBe("admin");
    registry.register({ id: "offline", label: "Offline", kind: "action" }, () => {});
    expect(api.state("offline")).toBeNull();
  });

  it("stops a replaced value source and ignores its later values", () => {
    const { registry, api } = setup();
    let oldEmit: (value: JsonValue) => void = () => {};
    const stopOld = vi.fn();
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => {
      oldEmit = emit;
      emit(1);
      return stopOld;
    });
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => emit(10));
    expect(stopOld).toHaveBeenCalledTimes(1);
    oldEmit(2);
    expect(api.state("count")).toBe(10);
  });

  it("removes a control with its unregister function, once", () => {
    const { registry, api } = setup();
    const stop = vi.fn();
    const unregister = registry.register({ id: "count", label: "Count", kind: "value" }, () => stop);
    const listener = vi.fn();
    api.subscribe(listener);
    unregister();
    unregister();
    expect(api.list()).toEqual([]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    registry.register({ id: "count", label: "Count", kind: "value" }, () => {});
    unregister();
    expect(api.list()).toHaveLength(1);
  });

  it("gives a replacement the option a run chose while the control was being replaced", async () => {
    const { registry, api } = setup();
    const noop = () => {};
    let finish: () => void = noop;
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    const run = api.run("role", "viewer");
    await vi.waitFor(() => expect(finish).not.toBe(noop));
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions, initial: "owner" }, () => {});
    finish();
    expect(await run).toMatchObject({ ok: true });
    // The handler changed the page, so the replacement shows its choice.
    expect(api.state("role")).toBe("viewer");
  });
});

describe("subscribing", () => {
  it("sends a snapshot after each change and stops after unsubscribe", async () => {
    const { registry, api } = setup();
    const snapshots: DevControlsSnapshot[] = [];
    const unsubscribe = api.subscribe((snapshot) => snapshots.push(snapshot));
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    await api.run("offline");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]!.controls[0]!.state).toBe(true);
    expect(snapshots[1]!.log).toHaveLength(1);
    unsubscribe();
    await api.run("offline");
    expect(snapshots).toHaveLength(2);
  });

  it("keeps notifying other subscribers when one throws", () => {
    const { registry, api } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const listener = vi.fn();
    api.subscribe(() => {
      throw new Error("bad subscriber");
    });
    api.subscribe(listener);
    registry.register({ id: "a", label: "A", kind: "action" }, () => {});
    expect(listener).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("the page API", () => {
  afterEach(() => {
    const holder = globalThis as Record<string | symbol, unknown>;
    delete holder[PAGE_API_GLOBAL];
    delete holder[Symbol.for("iterbar.controls.registry.v1")];
    delete holder[Symbol.for("iterbar.variants.registry.v1")];
  });

  it("lets a page subscriber run any declared option during a URL state sync", async () => {
    const handler = vi.fn();
    registerDevControl({ id: "mockup.role", label: "Role", kind: "select", options: roleOptions }, handler);
    const { controls } = (readPageApi(window) as unknown as { controls: DevControlsApi });
    const runs: ReturnType<DevControlsApi["run"]>[] = [];
    const snapshots: DevControlsSnapshot[] = [];
    const unsubscribe = controls.subscribe((snapshot) => {
      snapshots.push(snapshot);
      runs.push(controls.run("mockup.role", "owner"));
    });
    const roleFromUrl = new URLSearchParams("state=viewer").get("state")!;
    getDevControlsRegistry().setState("mockup.role", roleFromUrl);
    unsubscribe();

    expect(snapshots).toEqual([{
      controls: [expect.objectContaining({ state: "viewer", options: roleOptions })],
      log: [],
    }]);
    expect(handler).not.toHaveBeenCalled();
    expect(await Promise.all(runs)).toEqual([expect.objectContaining({ input: "owner", ok: true, seq: 1 })]);
    expect(handler).toHaveBeenCalledExactlyOnceWith("owner");
  });

  it("reuses a shared registry that has no start-order metadata", async () => {
    const entry: DevControlRun = {
      id: "seed", seq: 1, time: new Date(FIXED_TIME).toISOString(), ok: true,
    };
    const run = async () => entry;
    const legacy = {
      register: vi.fn(),
      run,
      subscribe: vi.fn(),
      api: { ...setup().api, run, log: () => [entry] },
    };
    Object.defineProperty(globalThis, Symbol.for("iterbar.controls.registry.v1"), { value: legacy, configurable: true });
    const shared = getDevControlsRegistry();
    expect(shared).toBe(legacy);
    expect(await shared.api.run("seed")).toEqual(entry);
  });

  it("installs the shared registry as window.__ITERBAR__.controls beside the variants page API", async () => {
    const unregister = registerDevControl({ id: "act", label: "Act", kind: "action" }, () => "done");
    const pageApi = readPageApi(window);
    expect(pageApi).not.toBeNull();
    const controls = (pageApi as unknown as { controls: DevControlsApi }).controls;
    expect(controls).toBe(getDevControlsRegistry().api);
    expect(controls.list().map((control) => control.id)).toEqual(["act"]);
    expect(await controls.run("act")).toMatchObject({ ok: true, result: "done" });
    expect(pageApi!.getSnapshot().slots).toEqual([]);
    unregister();
    expect(controls.list()).toEqual([]);
  });

  it("does not replace other controls or extend a frozen page API", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = createDevControlsRegistry();
    expect(installControlsApi(registry, { controls: {} })).toBe(false);
    expect(installControlsApi(registry, Object.freeze({}))).toBe(false);
    const pageApi = {};
    expect(installControlsApi(registry, pageApi)).toBe(true);
    expect(installControlsApi(registry, pageApi)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("keeps an older shared registry without setState and refuses state updates with a named error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const current = createDevControlsRegistry();
    const older = {
      register: current.register.bind(current),
      run: current.run.bind(current),
      subscribe: current.subscribe.bind(current),
      list: current.list.bind(current),
      api: current.api,
    };
    const holder = globalThis as Record<symbol, unknown>;
    Object.defineProperty(holder, Symbol.for("iterbar.controls.registry.v1"), { value: older, configurable: true });
    const snapshots: string[][] = [];
    older.subscribe((snapshot) => snapshots.push(snapshot.controls.map((control) => control.id)));
    registerDevControl({ id: "fake.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }] }, () => {});

    const registry = getDevControlsRegistry();
    expect(registry).toBe(older);
    expect(getDevControlsRegistry()).toBe(older);
    expect(registry.list().map((control) => control.id)).toEqual(["fake.role"]);
    expect(() => registry.setState("fake.role", "viewer")).toThrow(expect.objectContaining({
      name: "DevControlError", code: "not_runnable", message: expect.stringContaining("older @iterbar/controls"),
    }));
    expect(current.state("fake.role")).toBe("owner");
    expect(await registry.run("fake.role", "viewer")).toMatchObject({ ok: true });
    expect(snapshots.at(-1)).toEqual(["fake.role"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("keeps a frozen older shared registry and refuses state updates with a named error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const current = createDevControlsRegistry();
    const older = Object.freeze({
      register: current.register.bind(current),
      run: current.run.bind(current),
      subscribe: current.subscribe.bind(current),
      list: current.list.bind(current),
      api: current.api,
    });
    const holder = globalThis as Record<symbol, unknown>;
    Object.defineProperty(holder, Symbol.for("iterbar.controls.registry.v1"), { value: older, configurable: true });
    const snapshots: string[][] = [];
    older.subscribe((snapshot) => snapshots.push(snapshot.controls.map((control) => control.id)));
    registerDevControl({ id: "fake.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }] }, () => {});

    const registry = getDevControlsRegistry();
    expect(getDevControlsRegistry()).toBe(registry);
    expect(registry.api).toBe(older.api);
    expect(registry.list().map((control) => control.id)).toEqual(["fake.role"]);
    expect(() => registry.setState("fake.role", "viewer")).toThrow(expect.objectContaining({
      name: "DevControlError", code: "not_runnable", message: expect.stringContaining("older @iterbar/controls"),
    }));
    expect(current.state("fake.role")).toBe("owner");
    expect(await registry.run("fake.role", "viewer")).toMatchObject({ ok: true });
    expect(current.state("fake.role")).toBe("viewer");
    expect(snapshots.at(-1)).toEqual(["fake.role"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("round trips that must not lose or change state", () => {
  it("keeps a select's choice and a toggle's setting when dispose unregisters before the new module registers", async () => {
    const { registry, api } = setup();
    const offRole = registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    const offToggle = registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    await api.run("role", "viewer");
    await api.run("offline");
    offRole();
    offToggle();
    expect(api.list()).toEqual([]);
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    expect(api.state("role")).toBe("viewer");
    expect(api.state("offline")).toBe(true);
  });

  it("runs overlapping toggle flips one after another", async () => {
    const { registry, api } = setup();
    const calls: boolean[] = [];
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, async (on) => {
      calls.push(on);
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await Promise.all([api.run("offline"), api.run("offline")]);
    expect(calls).toEqual([true, false]);
    expect(api.state("offline")).toBe(false);
  });

  it("ends a select at the last run's option even when an earlier handler is slower", async () => {
    const { registry, api } = setup();
    registry.register({ id: "role", label: "Role", kind: "select", options: roleOptions }, (option) =>
      new Promise((resolve) => setTimeout(resolve, option === "viewer" ? 20 : 1)));
    await Promise.all([api.run("role", "viewer"), api.run("role", "owner")]);
    expect(api.state("role")).toBe("owner");
  });

  it("logs the input the handler was called with, and hands out frozen entries", async () => {
    const { registry, api } = setup();
    registry.register({ id: "act", label: "Act", kind: "action" }, (input) => {
      (input as { items: string[] }).items.push("changed by handler");
      return { count: 1 };
    });
    const input = { items: [] as string[] };
    const entry = await api.run("act", input);
    input.items.push("changed by caller");
    expect(entry.input).toEqual({ items: [] });
    expect(Object.isFrozen(entry.result)).toBe(true);
    expect(() => {
      (entry.result as { count: number }).count = 0;
    }).toThrow(TypeError);
    expect(api.log()[0]).toEqual({ seq: 1, startSeq: 1, id: "act", input: { items: [] }, time: new Date(FIXED_TIME).toISOString(), ok: true, result: { count: 1 } });
  });

  it("does not call toJSON: a value with one is checked as it is", async () => {
    const { registry, api } = setup();
    const handler = vi.fn(() => Object.assign([1], { toJSON: () => undefined }));
    registry.register({ id: "act", label: "Act", kind: "action" }, handler);
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => Object.assign([1], { toJSON: () => undefined }));
    const tricky = { toJSON: () => "x" };
    expect((await rejection(api.run("act", tricky as never))).code).toBe("invalid_input");
    expect(await api.run("act")).toMatchObject({ ok: true, result: [1] });
    expect(await api.run("offline")).toMatchObject({ ok: true, input: true });
    expect(api.state("offline")).toBe(true);
  });

  it("makes the replacement current before stopping the old value source", () => {
    const { registry, api } = setup();
    const seen: JsonValue[] = [];
    api.subscribe((snapshot) => seen.push(snapshot.controls[0]?.state ?? "none"));
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => {
      emit(1);
      return () => emit(99);
    });
    registry.register({ id: "count", label: "Count", kind: "value" }, (emit) => emit(2));
    expect(api.state("count")).toBe(2);
    expect(seen).not.toContain(99);
  });

  it("delivers a change a subscriber makes only after the current snapshot reached every subscriber", () => {
    const { registry, api } = setup();
    const second: number[] = [];
    let added = false;
    api.subscribe(() => {
      if (added) return;
      added = true;
      registry.register({ id: "b", label: "B", kind: "action" }, () => {});
    });
    api.subscribe((snapshot) => second.push(snapshot.controls.length));
    registry.register({ id: "a", label: "A", kind: "action" }, () => {});
    expect(second).toEqual([1, 2]);
  });
});

describe("hardening", () => {
  it("refuses a queued run whose control was unregistered, and runs a queued run on the replacement", async () => {
    const { registry, api } = setup();
    let finish: () => void = () => {};
    const oldHandler = vi.fn((on: boolean) => (on ? new Promise<void>((resolve) => {
      finish = resolve;
    }) : undefined));
    const unregister = registry.register({ id: "offline", label: "Offline", kind: "toggle" }, oldHandler);
    const first = api.run("offline");
    const second = api.run("offline");
    const third = api.run("offline");
    await vi.waitFor(() => expect(oldHandler).toHaveBeenCalledTimes(1));
    unregister();
    const newHandler = vi.fn();
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, newHandler);
    finish();
    expect(await first).toMatchObject({ ok: true, input: true });
    // The first run's result reaches the replacement, and the queued runs use the replacement's handler.
    expect(await second).toMatchObject({ ok: true, input: false });
    expect(await third).toMatchObject({ ok: true, input: true });
    expect(oldHandler).toHaveBeenCalledTimes(1);
    expect(newHandler.mock.calls).toEqual([[false], [true]]);
    expect(api.state("offline")).toBe(true);

    let release: (() => void) | undefined;
    const off = registry.register({ id: "slow", label: "Slow", kind: "toggle" }, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const running = api.run("slow");
    const waiting = api.run("slow");
    await vi.waitFor(() => expect(release).not.toBe(undefined));
    off();
    release!();
    expect(await running).toMatchObject({ ok: true });
    expect((await rejection(waiting)).code).toBe("unknown_control");
  });

  it("keeps running a toggle after a handler throws an error whose message cannot be read", async () => {
    const { registry, api } = setup();
    let calls = 0;
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error("hidden");
        Object.defineProperty(error, "message", { get: () => { throw new Error("no message"); } });
        throw error;
      }
    });
    expect(await api.run("offline")).toMatchObject({ ok: false, error: "Unknown error" });
    expect(await api.run("offline")).toMatchObject({ ok: true, input: true });
  });

  it("refuses accessors and proxies that throw, and keeps -0 as 0 for both the handler and the log", async () => {
    const { registry, api } = setup();
    const handler = vi.fn();
    registry.register({ id: "act", label: "Act", kind: "action" }, handler);
    const getter = Object.defineProperty({}, "x", { enumerable: true, get: () => { throw new Error("getter ran"); } });
    const proxy = new Proxy({}, { ownKeys: () => { throw new Error("trap ran"); } });
    expect((await rejection(api.run("act", getter as never))).code).toBe("invalid_input");
    expect((await rejection(api.run("act", proxy as never))).code).toBe("invalid_input");
    const entry = await api.run("act", { value: -0 });
    expect(Object.is((handler.mock.calls[0]![0] as { value: number }).value, 0)).toBe(true);
    expect(Object.is((entry.input as { value: number }).value, 0)).toBe(true);
  });

  it("records an uncopyable toggle result as no result, after the state changed", async () => {
    const { registry, api } = setup();
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () =>
      Object.defineProperty({}, "x", { enumerable: true, get: () => { throw new Error("getter ran"); } }));
    const entry = await api.run("offline");
    expect(entry).toEqual({ seq: 1, startSeq: 1, id: "offline", input: true, time: new Date(FIXED_TIME).toISOString(), ok: true });
    expect(api.state("offline")).toBe(true);
  });

  it("delivers every change in order, including ones a subscriber makes, as frozen snapshots", () => {
    const { registry, api } = setup();
    let emit: (value: JsonValue) => void = () => {};
    registry.register({ id: "count", label: "Count", kind: "value" }, (next) => {
      emit = next;
    });
    const seen: JsonValue[] = [];
    api.subscribe((snapshot) => {
      if (snapshot.controls[0]!.state === 0) {
        emit(1);
        emit(2);
      }
    });
    api.subscribe((snapshot) => {
      seen.push(snapshot.controls[0]!.state);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.controls)).toBe(true);
      expect(Object.isFrozen(snapshot.controls[0])).toBe(true);
    });
    emit(0);
    expect(seen).toEqual([0, 1, 2]);
  });
});
