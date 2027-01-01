import { assetPicture } from "@designplane/core";
import type { IterationClient } from "@devroll/iteration/client";
import { describe, expect, it, vi } from "vitest";
import { buildMessageContext, type PickedMessage } from "../canvas/comment";
import { anchor, thread } from "../canvas/fixtures";
import { threadPlace } from "../canvas/pages";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { Workspace } from "../state/workspace.svelte";
import { commentSubject, gonePlaces, noPicture } from "./comments";
import { placeGroups } from "./plan";
import { pebble } from "./test-support";

const info = pebble();
const tiles = placeGroups(info, "both").flatMap(({ frames }) => frames.flatMap(({ rows }) => rows.flat()));
const tile = (id: string) => tiles.find((each) => each.id === id)!;
const POST = "place:pebble/post/tern@1200~dark";
const drawn = (type: string, theme: "light" | "dark", version?: string, places = info) =>
  JSON.stringify(assetPicture(places.brands[0]!.brand, type, theme, version));
const picked = (about?: string): PickedMessage => ({
  type: "picked", pageUrl: "http://127.0.0.1:5173/__designplane/place/pebble/post", ...(about ? { about } : {}),
  target: { selector: ":root > body > img", textExcerpt: "", boundingBox: { x: 5, y: 6, width: 48, height: 48 }, sourceLocation: null },
});

describe("what a comment on a place is about", () => {
  it("is the picked asset with its file, else the one the place is about", () => {
    expect(commentSubject(info, tile(POST), drawn("badge", "dark"), {})).toEqual({
      filePath: "brand/badge-dark.svg", subject: { about: "asset:pebble/badge/tern", brand: "Tern", asset: "Badge", place: "Pebble Post", colors: "dark" },
    });
    for (const about of [undefined, "none-such"]) {
      expect(commentSubject(info, tile(POST), about, {})).toMatchObject({ filePath: "brand/card-dark.svg", subject: { asset: "Card" } });
    }
  });

  it("names the light file where a place shows that in dark too, and the version that is looked at", () => {
    expect(commentSubject(info, tile("place:pebble/notes/tern@1200~dark"), drawn("badge", "light"), {})).toMatchObject({ filePath: "brand/badge-light.svg", subject: { colors: "light" } });
    const versions = pebble();
    versions.brands[0]!.brand.assets["card"] = { versions: { First: "brand/a.svg", Second: "brand/b.svg" } };
    expect(commentSubject(versions, tile(POST), drawn("card", "dark", "Second", versions), {})).toMatchObject({ filePath: "brand/b.svg", subject: { version: "Second" } });
  });

  it("uses the exact picture picked, even when that type also fills a forced-light gap", () => {
    const other = pebble((plugin) => {
      plugin.assets.find(({ id }) => id === "sign")!.standsFor = ["badge"];
    });
    other.brands[0]!.brand.assets["sign"] = { versions: {
      First: "brand/first.svg", Picked: { light: "brand/light.svg", dark: "brand/dark.svg" },
    } };
    const drawn = JSON.stringify({ type: "sign", path: "brand/dark.svg", theme: "dark", version: "Picked" });
    expect(commentSubject(other, tile("place:pebble/notes/tern@1200~dark"), drawn, {})).toMatchObject({
      filePath: "brand/dark.svg", subject: { asset: "Sign", colors: "dark", version: "Picked" },
    });
  });

  it("names no place on the board, and says nothing about a frame", () => {
    const board = commentSubject(info, tile("asset:pebble/badge/tern@48~dark"), undefined, {});
    expect(board).toEqual({ filePath: "brand/badge-dark.svg", subject: { about: "asset:pebble/badge/tern", brand: "Tern", asset: "Badge", colors: "dark" } });
    expect(commentSubject(info, { ...tile(POST), place: undefined, sourceId: "landing/hero" }, "badge", {})).toBeNull();
  });

  it("belongs to the chat of its asset", () => {
    const { filePath, subject } = commentSubject(info, tile(POST), drawn("badge", "dark"), {})!;
    const context = buildMessageContext({ ...tile(POST), filePath }, picked(drawn("badge", "dark")), [], subject);
    expect(context.surface).toEqual({ tileId: POST, frameId: null, filePath, ...subject });
    expect(threadPlace({ anchor: context })).toBe("asset:pebble/badge/tern");
  });
});

describe("a comment without a picture", () => {
  const send = async (tileId: string, shot: { png: Blob } | { reason: string }) => {
    const client = {
      getState: () => ({ defaults: null }), createThread: vi.fn(() => Promise.resolve({ id: "thread-a", kind: "comment" })),
      postMessage: vi.fn(() => Promise.resolve({ id: "thread-a", kind: "comment" })), subscribe: () => () => undefined,
    };
    const api = { ...createApi({ key: "key" }), setSelection: () => Promise.resolve() };
    const ws = new Workspace({ api, events: {} as EventStream, client: client as unknown as IterationClient });
    ws.project.apply({ type: "places.changed", places: info });
    ws.tiles.attach(tileId, { send: () => undefined, capture: () => Promise.resolve(shot) });
    ws.setPicking("comment");
    await ws.picked(tile(tileId), picked());
    ws.commentText = "Larger";
    await ws.sendComment();
    expect(ws.commentError).toBeNull();
    return client.postMessage.mock.calls[0] as unknown as [string, { text: string; screenshots: Blob[] }];
  };

  it("is sent with one sentence that says why", async () => {
    const [, message] = await send(POST, { reason: "The screenshot failed: the image is empty" });
    expect(message).toMatchObject({ text: "Larger\n\nThere is no picture of the element: the image is empty.", screenshots: [] });
    expect(noPicture("The frame did not answer within 5 seconds")).toBe("There is no picture of the element: The frame did not answer within 5 seconds.");
  });

  it("has only the picture when there is one", async () => {
    const png = new Blob(["png"]);
    expect((await send(POST, { png }))[1]).toMatchObject({ text: "Larger", screenshots: [png] });
  });
});

describe("the comments of a place that is gone", () => {
  const { subject } = commentSubject(info, tile(POST), drawn("card", "dark"), {})!;
  const on = (id: string, tileId: string, over = {}) => {
    const base = anchor(tileId, null, 1200);
    return thread(id, { anchor: { ...base, surface: { ...base.surface, ...subject } }, ...over });
  };
  const threads = [on("a", POST), on("b", `${POST}@viewer`, { status: "done" }), on("c", POST, { status: "archived" }), on("d", "asset:pebble/card/tern@1200~light"), thread("e", { anchor: anchor("landing/hero@390", "landing/hero", 390) })];

  it("stay together under its name, and nothing is said of one that is there", () => {
    expect(gonePlaces(threads, new Set())).toMatchObject([{ source: "place:pebble/post/tern", name: "Tern · Pebble Post", threads: [{ id: "a" }, { id: "b" }] }]);
    expect(gonePlaces(threads, new Set(["place:pebble/post/tern"]))).toEqual([]);
  });

  it("are known by what the canvas shows, and count in their scene while the place is there", () => {
    const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: {} as IterationClient });
    ws.threads.threads = threads;
    expect(ws.gonePlaces).toEqual([]);
    ws.project.apply({ type: "places.changed", places: pebble() });
    expect(ws.gonePlaces).toEqual([]);
    expect(ws.placeBlocks.get("place:pebble/post/tern")).toBe("scene:pebble/shore/tern");
    expect(ws.placeBlocks.get("asset:pebble/card/tern")).toBe("board:tern");
    ws.project.apply({ type: "places.changed", places: pebble((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "post"); }) });
    expect(ws.gonePlaces.map(({ name }) => name)).toEqual(["Tern · Pebble Post"]);
  });
});
