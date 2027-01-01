import type { IterationClient } from "@devroll/iteration/client";
import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import Tile from "../canvas/Tile.svelte";
import { METRICS } from "../canvas/layout";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { Workspace } from "../state/workspace.svelte";
import { findingOf } from "./findings";
import { pebble } from "./test-support";

const CUT = "Pebble Post cuts 60 px off each side.";
const LIGHT = "Pebble Notes shows the light badge here too.";

function find(place: string, asset: string, theme: "light" | "dark", info = pebble(), choice = {}) {
  const { plugin } = info.plugins[0]!;
  return findingOf(plugin, plugin.places.find(({ id }) => id === place)!, info.brands[0]!.brand, asset, theme, choice);
}

function open(change?: Parameters<typeof pebble>[0]) {
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: {} as IterationClient });
  ws.project.apply({ type: "places.changed", places: pebble(change) });
  return ws;
}
const show = (ws: Workspace, id: string) => render(Tile, { ws, box: ws.tile(id)!, origin: "http://localhost:5173", live: false });

describe("the finding of a place", () => {
  it("counts for a brand that has one of its assets", () => {
    expect(find("post", "card", "light")).toBe(CUT);
    expect(find("shelf", "badge", "light")).toBeNull();
    const info = pebble();
    delete info.brands[0]!.brand.assets["card"];
    expect(find("post", "badge", "light", info)).toBeNull();
  });

  it("with colours counts only in them, and only for a pair of files", () => {
    expect(find("notes", "card", "dark")).toBe(LIGHT);
    expect(find("notes", "card", "light")).toBeNull();
    const info = pebble();
    info.brands[0]!.brand.assets["badge"] = "brand/badge-light.svg";
    expect(find("notes", "card", "dark", info)).toBeNull();
    // The version that is looked at counts.
    info.brands[0]!.brand.assets["badge"] = { versions: { One: "a.svg", Two: { light: "b.svg", dark: "c.svg" } } };
    expect(find("notes", "card", "dark", info)).toBeNull();
    expect(find("notes", "card", "dark", info, { tern: { badge: "Two" } })).toBe(LIGHT);
  });

  it("does not count for an asset another one stands for, and for that one only while it is looked at", () => {
    expect(find("post", "code-card", "light")).toBeNull();
    const info = pebble((plugin) => { plugin.places[0]!.finding!.assets = ["sign"]; });
    expect(find("post", "sign", "light", info)).toBe(CUT);
    expect(find("post", "card", "light", info)).toBeNull();
  });
});

describe("a finding on the canvas", () => {
  it("stands under its window, which keeps room for it, and is not one of the things to fix", () => {
    const ws = open();
    const { getByText } = show(ws, "place:pebble/post/tern@1200~light");
    expect(getByText(CUT).closest(".finding")).not.toBeNull();
    const bottom = (from: Workspace) => { const { y, height } = from.layout.frames[0]!; return y + height; };
    const without = open((plugin) => { delete plugin.places[0]!.finding; });
    expect(bottom(ws) - bottom(without)).toBeGreaterThanOrEqual(3 * 18);
    expect(ws.layout.tiles.find(({ spec }) => spec.id.includes("post/tern"))!.headerHeight).toBe(METRICS.tileHeader);
    expect(ws.project.places.problems).toEqual([]);
  });

  it("shows HTML as text", () => {
    const text = 'Cuts <b>60 px</b> <img src="x">';
    const ws = open((plugin) => { plugin.places[0]!.finding!.text = text; });
    const { getByText, container } = show(ws, "place:pebble/post/tern@1200~light");
    expect(getByText(text)).toBeTruthy();
    expect(container.querySelector(".finding b, .finding img")).toBeNull();
  });

  it("goes with its place, and the others stay", () => {
    const texts = (ws: Workspace) => ws.layout.tiles.map(({ spec }) => spec.place?.finding).filter(Boolean);
    const ws = open();
    ws.setPlaceTheme("both");
    expect(new Set(texts(ws))).toEqual(new Set([CUT, LIGHT]));
    const less = open((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "post"); });
    less.setPlaceTheme("both");
    expect(new Set(texts(less))).toEqual(new Set([LIGHT]));
  });
});
