/** What one tile's page has told the canvas, and the handshake that decides whether it connected at all. */
import type { CaptureChildMessage, SlotState } from "@designplane/core";

export const HANDSHAKE_TIMEOUT_MS = 6000;
export const HELLO_INTERVAL_MS = 750;

/**
 * `idle`: no iframe. `loading`: iframe mounted, no answer yet. `ready`: the page answered.
 * `disconnected`: no answer within the timeout; a late answer still moves it to `ready`.
 */
export type TileStatus = "idle" | "loading" | "ready" | "disconnected";

export interface TileRuntime {
  status: TileStatus;
  slots: SlotState[];
  documentHeight: number | null;
  title: string | null;
  /** The last error the page reported. */
  error: string | null;
}

export const IDLE_TILE: TileRuntime = Object.freeze({ status: "idle", slots: [], documentHeight: null, title: null, error: null });

export type TileEvent =
  | { type: "mount" }
  | { type: "unmount" }
  | { type: "timeout" }
  | { type: "message"; message: CaptureChildMessage };

/** Pure transition. Messages for picking and capture do not change the runtime. */
export function reduceTile(state: TileRuntime, event: TileEvent): TileRuntime {
  switch (event.type) {
    case "mount":
      return { ...IDLE_TILE, status: "loading", documentHeight: state.documentHeight };
    case "unmount":
      // The height stays so the canvas does not jump when the tile loads again.
      return { ...IDLE_TILE, documentHeight: state.documentHeight, slots: state.slots };
    case "timeout":
      return state.status === "loading" ? { ...state, status: "disconnected" } : state;
    case "message": {
      if (state.status === "idle") return state;
      const { message } = event;
      switch (message.type) {
        case "ready":
          return { status: "ready", slots: message.slots, documentHeight: message.documentHeight, title: message.title, error: null };
        case "resized":
          return { ...state, documentHeight: message.documentHeight };
        case "slots":
          return { ...state, slots: message.slots };
        case "error":
          return { ...state, error: message.message };
        default:
          return state;
      }
    }
  }
}

export interface TileTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface TileControllerOptions {
  onChange(state: TileRuntime): void;
  /** Sends the greeting the page answers with `ready`. Called when the iframe loads and again until it answers. */
  sendHello(): void;
  timers?: TileTimers;
  handshakeMs?: number;
  helloEveryMs?: number;
  initial?: TileRuntime;
}

export interface TileController {
  readonly state: TileRuntime;
  /** The iframe was mounted or reloaded. */
  mount(): void;
  /** The iframe fired `load`. */
  loaded(): void;
  receive(message: CaptureChildMessage): void;
  unmount(): void;
}

const browserTimers: TileTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as number),
};

export function createTileController(options: TileControllerOptions): TileController {
  const { timers = browserTimers, handshakeMs = HANDSHAKE_TIMEOUT_MS, helloEveryMs = HELLO_INTERVAL_MS } = options;
  let state = options.initial ?? IDLE_TILE;
  let timeout: unknown = null;
  let greeting: unknown = null;
  let loads = 0;

  const apply = (event: TileEvent) => {
    const next = reduceTile(state, event);
    if (next === state) return;
    state = next;
    options.onChange(state);
  };
  const stopGreeting = () => {
    if (greeting !== null) timers.clearInterval(greeting);
    greeting = null;
  };
  const stopTimers = () => {
    if (timeout !== null) timers.clearTimeout(timeout);
    timeout = null;
    stopGreeting();
  };

  const mount = () => {
    stopTimers();
    apply({ type: "mount" });
    timeout = timers.setTimeout(() => {
      timeout = null;
      apply({ type: "timeout" });
    }, handshakeMs);
  };

  return {
    get state() {
      return state;
    },
    mount() {
      loads = 0;
      mount();
    },
    loaded() {
      loads += 1;
      // The page loaded again by itself: it knows nothing of what the one before was told.
      if (loads > 1) mount();
      if (state.status !== "loading" && state.status !== "disconnected") return;
      options.sendHello();
      // The page's script can start after `load`, so the greeting repeats until it is answered.
      stopGreeting();
      greeting = timers.setInterval(() => options.sendHello(), helloEveryMs);
    },
    receive(message) {
      if (message.type === "ready") stopTimers();
      apply({ type: "message", message });
    },
    unmount() {
      stopTimers();
      apply({ type: "unmount" });
    },
  };
}
