import { describe, expect, it } from "vitest";
import { anchor, thread, tileSpec } from "./fixtures";
import { pinnedThreads, pinTile, placePins } from "./pins";

const tiles = [
  tileSpec({ id: "landing/hero@390", width: 390 }),
  tileSpec({ id: "landing/hero@1440", width: 1440 }),
  tileSpec({ id: "landing/hero@1440~ghost", width: 1440, variantLabel: "ghost" }),
  tileSpec({ id: "route-home@390", kind: "route", sourceId: "route-home", frameId: null, filePath: null, width: 390 }),
];

describe("pins", () => {
  it("numbers comment threads in the order they were made, whatever order they arrive in", () => {
    const threads = [
      thread("thread-b", { createdAt: "2026-01-02T00:00:00.000Z", anchor: anchor("landing/hero@390", "landing/hero", 390) }),
      thread("thread-a", { createdAt: "2026-01-01T00:00:00.000Z", anchor: anchor("landing/hero@1440", "landing/hero", 1440) }),
    ];
    expect(pinnedThreads(threads).map(({ id }) => id)).toEqual(["thread-a", "thread-b"]);
    const pins = placePins(threads, tiles);
    expect(pins.get("landing/hero@1440")).toEqual([{ threadId: "thread-a", number: 1, x: 10, y: 20, done: false }]);
    expect(pins.get("landing/hero@390")).toEqual([{ threadId: "thread-b", number: 2, x: 10, y: 20, done: false }]);
  });

  it("pins only on the width the comment was made at", () => {
    const pins = placePins([thread("thread-a", { anchor: anchor("landing/hero@390", "landing/hero", 390) })], tiles);
    expect([...pins.keys()]).toEqual(["landing/hero@390"]);
  });

  it("pins on the exact tile, so a comment on a variant stays on that variant", () => {
    const onVariant = thread("thread-a", { anchor: anchor("landing/hero@1440~ghost", "landing/hero", 1440) });
    expect(pinTile(onVariant, tiles)?.id).toBe("landing/hero@1440~ghost");
  });

  it("falls back to the frame's tile at that width when the variant tile is gone", () => {
    const orphan = thread("thread-a", { anchor: anchor("landing/hero@1440~removed", "landing/hero", 1440) });
    expect(pinTile(orphan, tiles)?.id).toBe("landing/hero@1440");
  });

  it("has no pin when the width is no longer shown", () => {
    const pins = placePins([thread("thread-a", { anchor: anchor("landing/hero@768", "landing/hero", 768) })], tiles);
    expect(pins.size).toBe(0);
  });

  it("pins a comment on a route tile by its tile id", () => {
    const pins = placePins([thread("thread-a", { anchor: anchor("route-home@390", null, 390, 40, 60) })], tiles);
    expect(pins.get("route-home@390")?.[0]).toMatchObject({ x: 40, y: 60 });
  });

  it("skips general chats, winner threads, archived threads and anchors without a target", () => {
    const threads = [
      thread("thread-chat", { kind: "chat" }),
      thread("thread-winner", { kind: "choose_variant", anchor: anchor("landing/hero@390", "landing/hero", 390) }),
      thread("thread-old", { status: "archived", anchor: anchor("landing/hero@390", "landing/hero", 390) }),
      thread("thread-bare", { anchor: { ...anchor("landing/hero@390", "landing/hero", 390), target: null } }),
    ];
    expect(placePins(threads, tiles).size).toBe(0);
  });

  it("marks a finished comment and keeps its number", () => {
    const threads = [
      thread("thread-a", { status: "done", anchor: anchor("landing/hero@390", "landing/hero", 390) }),
      thread("thread-b", { createdAt: "2026-01-03T00:00:00.000Z", anchor: anchor("landing/hero@390", "landing/hero", 390, 30, 30) }),
    ];
    expect(placePins(threads, tiles).get("landing/hero@390")).toEqual([
      { threadId: "thread-a", number: 1, x: 10, y: 20, done: true },
      { threadId: "thread-b", number: 2, x: 30, y: 30, done: false },
    ]);
  });

  it("keeps a pin inside the tile when the target lies outside what the tile shows", () => {
    const far = thread("thread-a", { anchor: anchor("landing/hero@390", "landing/hero", 390, 900, 9000) });
    expect(placePins([far], tiles, { "landing/hero@390": 4000 }).get("landing/hero@390")?.[0]).toMatchObject({ x: 390, y: 4000 });
    const negative = thread("thread-b", { anchor: anchor("landing/hero@390", "landing/hero", 390, -5, -5) });
    expect(placePins([negative], tiles).get("landing/hero@390")?.[0]).toMatchObject({ x: 0, y: 0 });
  });
});
