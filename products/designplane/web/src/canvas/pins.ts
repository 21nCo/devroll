/** Where comment threads are pinned on the canvas. */
import type { Thread } from "@devroll/iteration";
import { anchorFrameId, anchorTileId } from "./comment";
import { placeSourceOf } from "../places/comments";
import type { TileSpec } from "./layout";

export interface Pin {
  threadId: string;
  /** One-based, in the order the comments were made. */
  number: number;
  /** Top-left corner of the target inside the tile's page, in page pixels. */
  x: number;
  y: number;
  done: boolean;
  /** Set in a plugin's page, which says where this element is: the page can be narrower than where the comment was made. */
  selector?: string;
}

type PinThread = Pick<Thread, "id" | "kind" | "status" | "anchor" | "createdAt">;

/** Comment threads that still show a pin, oldest first; a thread's place in this list is its number. */
export function pinnedThreads<T extends PinThread>(threads: readonly T[]): T[] {
  return threads
    .filter((thread) => thread.kind === "comment" && thread.status !== "archived" && thread.anchor?.target != null)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
}

/**
 * The tile a thread is pinned on: the tile it was made on, else the first tile of the same frame at the same width.
 * A thread made at a width the canvas no longer shows has no pin.
 */
export function pinTile(thread: PinThread, tiles: readonly TileSpec[]): TileSpec | null {
  const width = thread.anchor?.viewportWidth ?? null;
  const madeOn = anchorTileId(thread);
  const source = placeSourceOf(thread);
  if (source !== null && madeOn !== null) {
    // The same place in the viewer and in its scene, at any width; in the other colours when only those are shown.
    const plain = (id: string) => id.replace(/@viewer$/, "");
    return tiles.find(({ id }) => plain(id) === plain(madeOn)) ?? tiles.find(({ sourceId }) => sourceId === source) ?? null;
  }
  const exact = tiles.find((tile) => tile.id === madeOn && (width === null || tile.width === width));
  if (exact) return exact;
  const frameId = anchorFrameId(thread);
  if (frameId === null || width === null) return null;
  return tiles.find((tile) => tile.frameId === frameId && tile.width === width) ?? null;
}

/** Pins by tile id. `pageHeights` keeps a pin inside the visible part of a tile whose page is cut off. */
export function placePins(threads: readonly PinThread[], tiles: readonly TileSpec[], pageHeights: Readonly<Record<string, number | undefined>> = {}): Map<string, Pin[]> {
  const pins = new Map<string, Pin[]>();
  pinnedThreads(threads).forEach((thread, index) => {
    const tile = pinTile(thread, tiles);
    const target = thread.anchor?.target;
    if (!tile || !target) return;
    const box = target.boundingBox;
    const inPlace = tile.kind === "place" || tile.kind === "asset";
    const scale = inPlace ? tile.width / (thread.anchor?.viewportWidth ?? tile.width) : 1;
    const maxY = pageHeights[tile.id] ?? Number.POSITIVE_INFINITY;
    const pin: Pin = {
      threadId: thread.id,
      number: index + 1,
      x: Math.min(Math.max(0, box.x * scale), tile.width),
      y: Math.min(Math.max(0, box.y), maxY),
      done: thread.status === "done",
      ...(inPlace ? { selector: target.selector } : {}),
    };
    const list = pins.get(tile.id);
    if (list) list.push(pin);
    else pins.set(tile.id, [pin]);
  });
  return pins;
}
