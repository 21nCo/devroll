import type { CaptureChildMessage } from "@designplane/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slot } from "./fixtures";
import { createTileController, HANDSHAKE_TIMEOUT_MS, HELLO_INTERVAL_MS, IDLE_TILE, reduceTile, type TileRuntime } from "./tile-machine";

const ready: Extract<CaptureChildMessage, { type: "ready" }> = { type: "ready", slots: [slot("cta", ["a", "b"])], documentHeight: 1200, title: "Hero" };

describe("reduceTile", () => {
  it("goes from idle to loading to ready", () => {
    const loading = reduceTile(IDLE_TILE, { type: "mount" });
    expect(loading.status).toBe("loading");
    const connected = reduceTile(loading, { type: "message", message: ready });
    expect(connected).toEqual({ status: "ready", slots: ready.slots, documentHeight: 1200, title: "Hero", error: null });
  });

  it("marks a page that never answers as disconnected, and only while it is loading", () => {
    const loading = reduceTile(IDLE_TILE, { type: "mount" });
    expect(reduceTile(loading, { type: "timeout" }).status).toBe("disconnected");
    const connected = reduceTile(loading, { type: "message", message: ready });
    expect(reduceTile(connected, { type: "timeout" })).toBe(connected);
  });

  it("accepts an answer that arrives after the timeout", () => {
    const late = reduceTile(reduceTile(reduceTile(IDLE_TILE, { type: "mount" }), { type: "timeout" }), { type: "message", message: ready });
    expect(late.status).toBe("ready");
  });

  it("follows resizes, slot changes and errors", () => {
    let state = reduceTile(reduceTile(IDLE_TILE, { type: "mount" }), { type: "message", message: ready });
    state = reduceTile(state, { type: "message", message: { type: "resized", documentHeight: 640 } });
    expect(state.documentHeight).toBe(640);
    state = reduceTile(state, { type: "message", message: { type: "slots", slots: [] } });
    expect(state.slots).toEqual([]);
    state = reduceTile(state, { type: "message", message: { type: "error", message: "Component threw" } });
    expect(state).toMatchObject({ status: "ready", error: "Component threw" });
  });

  it("ignores messages that are not about the page's state, and everything while unmounted", () => {
    const connected = reduceTile(reduceTile(IDLE_TILE, { type: "mount" }), { type: "message", message: ready });
    expect(reduceTile(connected, { type: "message", message: { type: "pick-cancelled" } })).toBe(connected);
    expect(reduceTile(IDLE_TILE, { type: "message", message: ready })).toBe(IDLE_TILE);
  });

  it("keeps the last height and slots across an unmount so the canvas does not jump", () => {
    const connected = reduceTile(reduceTile(IDLE_TILE, { type: "mount" }), { type: "message", message: ready });
    const unmounted = reduceTile(connected, { type: "unmount" });
    expect(unmounted).toMatchObject({ status: "idle", documentHeight: 1200, slots: ready.slots, title: null });
    expect(reduceTile(unmounted, { type: "mount" })).toMatchObject({ status: "loading", documentHeight: 1200 });
  });
});

describe("createTileController", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const states: TileRuntime[] = [];
    const sendHello = vi.fn();
    const controller = createTileController({ onChange: (state) => states.push(state), sendHello });
    return { controller, states, sendHello };
  }

  it("reports a page that does not answer within six seconds", () => {
    const { controller, states } = setup();
    controller.mount();
    expect(controller.state.status).toBe("loading");
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1);
    expect(controller.state.status).toBe("loading");
    vi.advanceTimersByTime(1);
    expect(controller.state.status).toBe("disconnected");
    expect(states.map(({ status }) => status)).toEqual(["loading", "disconnected"]);
  });

  it("greets the page when it loads and again until it answers", () => {
    const { controller, sendHello } = setup();
    controller.mount();
    expect(sendHello).not.toHaveBeenCalled();
    controller.loaded();
    expect(sendHello).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HELLO_INTERVAL_MS * 2);
    expect(sendHello).toHaveBeenCalledTimes(3);
    controller.receive(ready);
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS * 2);
    expect(sendHello).toHaveBeenCalledTimes(3);
    expect(controller.state.status).toBe("ready");
  });

  it("does not time out once the page has answered", () => {
    const { controller } = setup();
    controller.mount();
    controller.receive(ready);
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS * 2);
    expect(controller.state.status).toBe("ready");
  });

  it("starts the wait again on a reload", () => {
    const { controller } = setup();
    controller.mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1000);
    controller.mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1);
    expect(controller.state.status).toBe("loading");
    vi.advanceTimersByTime(1);
    expect(controller.state.status).toBe("disconnected");
  });

  it("takes a page that loads again in the same frame for a new one", () => {
    const { controller, sendHello, states } = setup();
    controller.mount();
    controller.receive(ready);
    controller.loaded();
    expect(controller.state.status).toBe("ready");
    controller.loaded();
    expect(controller.state.status).toBe("loading");
    expect(sendHello).toHaveBeenCalledTimes(1);
    controller.receive(ready);
    expect(states.map(({ status }) => status)).toEqual(["loading", "ready", "loading", "ready"]);
    controller.loaded();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
    expect(controller.state.status).toBe("disconnected");
    controller.unmount();
  });

  it("stops every timer when the tile is unmounted", () => {
    const { controller, sendHello, states } = setup();
    controller.mount();
    controller.loaded();
    controller.unmount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS * 2);
    expect(sendHello).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.status).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps greeting a page marked disconnected, so one that starts late still connects", () => {
    const { controller, sendHello } = setup();
    controller.mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
    controller.loaded();
    expect(sendHello).toHaveBeenCalledTimes(1);
    controller.receive(ready);
    expect(controller.state.status).toBe("ready");
  });
});
