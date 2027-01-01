import type { CaptureParentMessage, SlotState } from "@designplane/core";
import { untrack } from "svelte";
import { IDLE_TILE, type TileRuntime } from "../canvas/tile-machine";

export type CaptureResult = { png: Blob } | { reason: string };

/** The canvas side of one tile's capture bridge. */
export interface TileBridge {
  send(message: CaptureParentMessage): void;
  capture(selector: string | null, timeoutMs: number): Promise<CaptureResult>;
}

function sameSlots(a: readonly SlotState[] | undefined, b: readonly SlotState[]): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

/** What every tile's page has reported, and the bridges of the tiles that are loaded. */
export class TilesState {
  runtimes = $state.raw<Readonly<Record<string, TileRuntime>>>({});
  /** The slots each frame reported, by frame id; any tile of the frame can report them. */
  frameSlots = $state.raw<Readonly<Record<string, readonly SlotState[]>>>({});
  readonly heights: Readonly<Record<string, number | undefined>> = $derived.by(() => {
    const heights: Record<string, number | undefined> = {};
    for (const [id, runtime] of Object.entries(this.runtimes)) heights[id] = runtime.documentHeight ?? undefined;
    return heights;
  });

  readonly #bridges = new Map<string, TileBridge>();
  /** The tiles that loaded themselves again: each does so once in this tab. */
  readonly retried = new Set<string>();

  runtime(tileId: string): TileRuntime {
    return this.runtimes[tileId] ?? IDLE_TILE;
  }

  /** Safe to call from an effect: it does not make the caller depend on what it replaces. */
  update(tileId: string, frameId: string | null, runtime: TileRuntime): void {
    untrack(() => {
      this.runtimes = { ...this.runtimes, [tileId]: runtime };
      if (frameId !== null && runtime.status === "ready" && !sameSlots(this.frameSlots[frameId], runtime.slots)) {
        this.frameSlots = { ...this.frameSlots, [frameId]: runtime.slots };
      }
    });
  }

  attach(tileId: string, bridge: TileBridge): () => void {
    this.#bridges.set(tileId, bridge);
    return () => {
      if (this.#bridges.get(tileId) === bridge) this.#bridges.delete(tileId);
    };
  }

  send(tileId: string, message: CaptureParentMessage): void {
    this.#bridges.get(tileId)?.send(message);
  }

  broadcast(message: CaptureParentMessage): void {
    for (const bridge of this.#bridges.values()) bridge.send(message);
  }

  async capture(tileId: string, selector: string | null, timeoutMs = 5000): Promise<CaptureResult> {
    const bridge = this.#bridges.get(tileId);
    if (!bridge) return { reason: "The tile is not loaded." };
    try {
      return await bridge.capture(selector, timeoutMs);
    } catch (error) {
      return { reason: error instanceof Error ? error.message : "The page could not be captured." };
    }
  }
}
