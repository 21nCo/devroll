import { placeAsset } from "@designplane/core";
import type { IterationClient } from "@devroll/iteration/client";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it } from "vitest";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { viewerTurn } from "../lib/keyboard";
import { Workspace } from "../state/workspace.svelte";
import { pebble } from "./test-support";
import Viewer from "./Viewer.svelte";
import { placeViewer, smallPicture, viewerAssets, viewerNext, viewerNow, viewerPlaces, viewerStart, viewerTiles } from "./viewer";

const info = pebble();
const ids = (asset: string, from = info) => viewerPlaces(from, "tern", asset).map(({ place }) => place.id);
const without = (gone: string) => pebble((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== gone); });

describe("the viewer's lists", () => {
  it("lists the places that name the asset in `viewer`, by their numbers there", () => {
    expect(ids("card")).toEqual(["post", "notes"]);
    // Post can show a badge too, but its `viewer` does not name it.
    expect(ids("badge")).toEqual(["notes", "shelf"]);
    const turned = pebble((plugin) => {
      plugin.places.find(({ id }) => id === "post")!.viewer = { card: 9 };
    });
    expect(ids("card", turned)).toEqual(["notes", "post"]);
  });

  it("has the brand's assets that have a place, and starts with the first in its first place", () => {
    const assets = viewerAssets(info, "tern").map(({ id }) => id);
    expect(assets[0]).toBe("card");
    expect(assets.every((id) => ids(id).length > 0)).toBe(true);
    expect(viewerStart(info, "tern")).toEqual({ brand: "tern", asset: "card", plugin: "pebble", place: "post" });
    expect(viewerStart(info, "nobody")).toBeNull();
  });

  it("follows the brand's own file, not the plugin's order", () => {
    const turned = pebble();
    const { brand } = turned.brands[0]!;
    brand.assets = Object.fromEntries(Object.entries(brand.assets).reverse());
    const own = Object.keys(brand.assets).filter((id) => ids(id, turned).length > 0);
    expect(own[0]).not.toBe("card");
    expect(viewerAssets(turned, "tern").map(({ id }) => id)).toEqual(own);
    expect(viewerStart(turned, "tern")).toMatchObject({ asset: own[0], place: ids(own[0]!, turned)[0] });
  });

  it("turns round the end and skips a place that was taken out", () => {
    const at = viewerStart(info, "tern", "badge")!;
    expect(viewerNext(info, at, 1).place).toBe("shelf");
    expect(viewerNext(info, viewerNext(info, at, 1), 1).place).toBe("notes");
    expect(viewerNext(info, at, -1).place).toBe("shelf");
    const less = without("shelf");
    expect(ids("badge", less)).toEqual(["notes"]);
    expect(viewerNext(less, at, 1)).toEqual(at);
    expect(viewerNow(less, { ...at, place: "shelf" })?.place).toBe("notes");
    expect(viewerNow(pebble((plugin) => { plugin.places = []; }), at)).toBeNull();
  });
});

describe("the windows in the viewer", () => {
  const post = viewerPlaces(info, "tern", "card")[0]!;

  it("are as wide as they are, or as there is room", () => {
    expect(viewerTiles(post, "card", "both", 1600).map(({ width, variantLabel }) => [width, variantLabel])).toEqual([[1200, "Light"], [1200, "Dark"]]);
    expect(viewerTiles(post, "card", "dark", 832).map(({ width, urlPath }) => [width, urlPath])).toEqual([[784, "/__designplane/place/pebble/post?brand=tern&asset=card&theme=dark&size=whole"]]);
  });

  it("stand beside each other where both fit, else one under the other, and reach their end", () => {
    const at = (width: number) => placeViewer(viewerTiles(post, "card", "both", width), { width, height: 700 });
    const [light, dark] = at(2600).tiles;
    expect(dark!.y).toBe(light!.y);
    expect(dark!.x).toBeGreaterThan(light!.x + light!.width);
    const low = at(1000);
    expect(low.tiles[1]!.y).toBeGreaterThan(low.tiles[0]!.y + low.tiles[0]!.height);
    expect(low.height).toBeGreaterThan(low.tiles[1]!.y + low.tiles[1]!.height);
    expect(low.width).toBeLessThanOrEqual(1000);
    const [one] = placeViewer(viewerTiles(post, "card", "light", 1000), { width: 1000, height: 700 }).tiles;
    expect([one!.y, one!.headerHeight]).toEqual([24, 0]);
  });

  it("are small pictures from their `start`, never past the end of the close-up, with a phone's upper corners", () => {
    const place = (id: string) => info.plugins[0]!.plugin.places.find((each) => each.id === id)!;
    expect(smallPicture(place("post"), 188, 150)).toMatchObject({ up: 0, height: 150, radius: "0px 0px 0 0" });
    expect(smallPicture(place("shelf"), 188, 150)).toMatchObject({ up: 100, radius: "44px 44px 0 0" });
    expect(smallPicture({ ...place("notes"), start: 400 }, 188, 150).up).toBe(0);
    expect(smallPicture({ ...place("shelf"), start: 500 }, 188, 150).up).toBeCloseTo(560 - (150 * 390) / 188);
  });
});

describe("the viewer on the screen", () => {
  let ws: Workspace;
  beforeEach(() => {
    ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: {} as IterationClient });
    ws.project.apply({ type: "places.changed", places: info });
  });

  it("opens for a brand and for the selected window, turns, and leaves the camera as it was", () => {
    ws.canvas.pan(-321, 45);
    const view = ws.canvas.view;
    ws.openViewer("tern");
    expect(ws.viewer).toMatchObject({ asset: "card", place: "post" });
    ws.turnViewer(1);
    expect(ws.viewer?.place).toBe("notes");
    expect(ws.escape()).toBe(true);
    expect([ws.viewer, ws.canvas.view]).toEqual([null, view]);

    const shelf = ws.layout.tiles.find(({ spec }) => spec.sourceId === "place:pebble/shelf/tern")!;
    ws.selectTile(shelf.spec.id);
    ws.openFullWidth();
    const plugin = info.plugins[0]!.plugin;
    expect(ws.viewer).toEqual({ brand: "tern", plugin: "pebble", place: "shelf", asset: placeAsset(plugin, plugin.places.find(({ id }) => id === "shelf")!, info.brands[0]!.brand) });
    ws.openFullWidth();
    expect([ws.viewer, ws.canvas.view]).toEqual([null, view]);
    ws.openFullWidth(ws.layout.tiles.find(({ spec }) => spec.asset?.type === "badge")!.spec);
    expect(ws.viewer).toMatchObject({ asset: "badge", place: "notes" });
  });

  it("shows the list, the note and one switcher; the bar's controls and the list turn it", async () => {
    ws.openViewer("tern");
    const { getByRole, getAllByRole, getByText, queryByRole, rerender } = render(Viewer, { ws, at: ws.viewer! });
    const turned = () => rerender({ at: ws.viewer! });
    const list = getByRole("navigation", { name: "Places of the Card" });
    expect([...list.querySelectorAll(".dp-place")].map((node) => node.textContent?.trim())).toEqual(["Pebble Post", "Pebble Notes"]);
    expect(getAllByRole("group", { name: "Colours of the places" })).toHaveLength(1);
    expect(getByText("Made up for tests. Pebble does not exist.")).toBeTruthy();
    expect(getByRole("button", { name: "Comment" })).toBeTruthy();
    // The viewer has no camera.
    expect(queryByRole("button", { name: "Fit" })).toBeNull();
    await fireEvent.click(getByRole("button", { name: "The next place (→)" }));
    await turned();
    expect(getByRole("heading", { name: /Pebble Notes/ })).toBeTruthy();
    expect(getByRole("button", { name: "Pebble Notes", current: true })).toBeTruthy();
    await fireEvent.click(getByRole("button", { name: "Pebble Post" }));
    expect(ws.viewer?.place).toBe("post");
    await fireEvent.click(getByRole("button", { name: /Back to scenes/ }));
    await waitFor(() => expect(ws.viewer).toBeNull());
  });

  it("keeps chat on the viewer's asset when the Next button, arrow or list crosses into another plugin", async () => {
    const two = pebble();
    two.plugins.push(pebble((plugin) => {
      plugin.name = "dune";
      plugin.places[0]!.title = "Dune Post";
    }).plugins[0]!);
    ws.project.apply({ type: "places.changed", places: two });
    ws.showInViewer({ brand: "tern", asset: "card", plugin: "pebble", place: "notes" });
    const { getByRole, rerender } = render(Viewer, { ws, at: ws.viewer! });
    expect(ws.chatPlace).toBe("asset:pebble/card/tern");
    await fireEvent.click(getByRole("button", { name: "The next place (→)" }));
    expect(ws.viewer?.plugin).toBe("dune");
    expect(ws.chatPlace).toBe("asset:dune/card/tern");
    await rerender({ at: ws.viewer! });
    ws.turnViewer(-1);
    expect(ws.chatPlace).toBe("asset:pebble/card/tern");
    await rerender({ at: ws.viewer! });
    await fireEvent.click(getByRole("button", { name: "Dune Post" }));
    expect(ws.chatPlace).toBe("asset:dune/card/tern");
  });

  it("moves chat with the shown asset when a places refresh removes its plugin", () => {
    const dune = pebble((plugin) => { plugin.name = "dune"; });
    ws.project.apply({ type: "places.changed", places: { ...info, plugins: [...info.plugins, ...dune.plugins] } });
    ws.openViewer("tern", "badge", "pebble");
    expect(ws.chatPlace).toBe("asset:pebble/badge/tern");
    ws.project.apply({ type: "places.changed", places: dune });
    expect(ws.viewer?.plugin).toBe("dune");
    expect(ws.chatPlace).toBe("asset:dune/badge/tern");
  });

  it("leaves the arrows to a menu, the tabs and a text field", () => {
    const press = (target: Element, key = "ArrowRight") => viewerTurn({ key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
    const inside = (html: string) => { const box = document.createElement("div"); box.innerHTML = html; return box.querySelector("b, input")!; };
    expect(["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "x"].map((key) => press(document.body, key))).toEqual([-1, -1, 1, 1, null]);
    for (const html of ['<ul role="menu"><b></b></ul>', '<div role="tablist"><b></b></div>', "<input>"]) expect(press(inside(html))).toBeNull();
  });
});
