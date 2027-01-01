import { describe, expect, it } from "vitest";
import { placeGroups } from "../places/plan";
import { pebble } from "../places/test-support";
import { viewerPlaces, viewerTiles } from "../places/viewer";
import { anchor, thread } from "./fixtures";
import { placePins } from "./pins";

const info = pebble();
const scene = (theme: "light" | "dark" | "both") => placeGroups(info, theme).flatMap(({ frames }) => frames.flatMap(({ rows }) => rows.flat()));
const post = viewerPlaces(info, "tern", "card")[0]!;
const viewer = (theme: "light" | "dark", room: number) => viewerTiles(post, "card", theme, room);
const on = (tileId: string, width = 1200) => thread("thread-a", { anchor: anchor(tileId, null, width, 600, 40) });
const LIGHT = "place:pebble/post/tern@1200~light";
const DARK = "place:pebble/post/tern@1200~dark";

describe("pins on places", () => {
  it("stands in the scene for a comment that was made in the viewer, in the same colours", () => {
    const pins = placePins([on(`${DARK}@viewer`)], scene("both"));
    expect([...pins]).toEqual([[DARK, [{ threadId: "thread-a", number: 1, x: 600, y: 40, done: false, selector: "h1" }]]]);
  });

  it("stands in the other colours when only those are shown, and never on the asset itself", () => {
    expect([...placePins([on(DARK)], scene("light")).keys()]).toEqual([LIGHT]);
    const board = scene("both").filter(({ kind }) => kind === "asset");
    expect(board.length).toBeGreaterThan(0);
    expect(placePins([on(DARK)], board).size).toBe(0);
  });

  it("goes with the width of the page until the page has said where the element is", () => {
    const narrow = viewer("light", 648);
    expect(narrow[0]!.width).toBe(600);
    expect(placePins([on(LIGHT)], narrow).get(`${LIGHT}@viewer`)).toMatchObject([{ x: 300, y: 40, selector: "h1" }]);
    expect(placePins([on(`${LIGHT}@viewer`, 600)], scene("light")).get(LIGHT)).toMatchObject([{ x: 1200, y: 40 }]);
  });

  it("stays on the asset of the board it was made on", () => {
    const badge = scene("both").filter(({ sourceId }) => sourceId === "asset:pebble/badge/tern");
    expect([...placePins([on(badge[1]!.id, 48)], scene("both")).keys()]).toEqual([badge[1]!.id]);
    expect([...placePins([on(badge[1]!.id, 48)], scene("light")).keys()]).toEqual([badge[0]!.id]);
  });
});
