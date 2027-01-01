import { describe, expect, it } from "vitest";
import { METRICS, placeCanvas } from "../canvas/layout";
import { linesOf, longestWord } from "../lib/text.svelte";
import { placeGroups } from "./plan";
import { pebble } from "./test-support";
import { NO_PLACES } from "./tiles";

describe("brand scenes and boards", () => {
  it("puts places in their plugin's scene order, about the first owned type in their viewer", () => {
    const [tern, wren] = placeGroups(pebble(), "both");
    expect(tern!.frames.map(({ place }) => place?.title)).toEqual(["Pebble Post and Pebble Notes", "At home", "Assets"]);
    expect(wren!.frames.map(({ place }) => place?.title)).toEqual(["Pebble Post and Pebble Notes", "Assets"]);
    const [light, dark] = tern!.frames[0]!.rows;
    expect(light?.map(({ urlPath }) => urlPath)).toEqual([
      "/__designplane/place/pebble/post?brand=tern&asset=card&theme=light&size=whole",
      "/__designplane/place/pebble/notes?brand=tern&asset=card&theme=light&size=whole",
    ]);
    expect(dark?.map(({ variantLabel }) => variantLabel)).toEqual(["Dark", "Dark"]);
    expect(tern!.frames[1]!.rows[0]![0]!.urlPath).toContain("asset=badge");
  });

  it("closes the gap and renames an untitled scene after a removal", () => {
    const original = placeGroups(pebble(), "light")[0]!;
    const without = placeGroups(pebble((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "post"); }), "light")[0]!;
    expect(without.frames[0]!.place?.title).toBe("Pebble Notes");
    expect(without.frames[0]!.rows[0]).toEqual([original.frames[0]!.rows[0]![1]]);
    expect(without.frames[1]).toEqual(original.frames[1]);
    const empty = placeGroups(pebble((plugin) => { plugin.places = plugin.places.filter(({ scene }) => scene !== "shore"); }), "light");
    expect(empty[0]!.frames.map(({ place }) => place?.title)).toEqual(["At home", "Assets"]);
    expect(empty[1]!.frames.map(({ place }) => place?.title)).toEqual(["Assets"]);
  });

  it("gives each asset its declared size and wraps labels within the scene width", () => {
    const info = pebble((plugin) => {
      const type = plugin.assets.find(({ id }) => id === "badge")!;
      type.width = 16;
      type.height = 16;
    });
    const tern = placeGroups(info, "both")[0]!;
    for (const zoom of [0.08, 0.14]) {
      const layout = placeCanvas([tern], {}, zoom);
      const width = Math.max(...layout.frames.filter(({ plan }) => !plan.board).map((frame) => frame.width));
      const pictures = layout.tiles.filter(({ spec }) => spec.asset);
      const badges = pictures.filter(({ spec }) => spec.asset?.type === "badge");
      expect(badges.length).toBeGreaterThan(0);
      expect(badges.map(({ width, pageHeight }) => [width, pageHeight])).toEqual(badges.map(() => [16, 16]));
      expect(pictures.every(({ x, width: tileWidth }) => x + tileWidth <= width)).toBe(true);
      for (const [index, tile] of pictures.entries()) {
        const next = pictures[index + 1];
        if (next?.y === tile.y) expect((next.x - tile.x) * zoom).toBeGreaterThanOrEqual(tile.spec.labelWidth! - 0.01);
      }
    }
    const board = placeGroups(info, "dark")[0]!.frames.at(-1)!;
    expect(board.rows.flat().every(({ urlPath }) => urlPath.endsWith("theme=dark"))).toBe(true);
  });

  it("keeps the names of phones apart, with room above for a third line", () => {
    const phones = (title: string) => placeGroups(pebble((plugin) => {
      for (const place of plugin.places) if (place.id !== "shelf") Object.assign(place, { title, whole: { width: 390, height: 844 } });
    }), "light").slice(0, 1);
    const row = (title: string, zoom: number) => placeCanvas(phones(title), {}, zoom).tiles.slice(0, 2);
    const [first, second] = row("Pebblestones on Shelves", 0.1);
    expect((second!.x - first!.x) * 0.1).toBeGreaterThan(longestWord("Pebblestones") + 4);
    expect(linesOf("Pebblestones on Shelves", 39)).toBe(3);
    for (const { headerHeight } of [first!, second!]) expect(headerHeight * 0.1).toBeGreaterThanOrEqual(3 * 13.2);
    expect(second!.y).toBe(first!.y);
    // Where the names fit, every window stands where it stood.
    const [near, next] = row("Pebble Shelf", 0.18);
    expect(next!.x - near!.x).toBe(390 + METRICS.tileGap);
    expect(near!.headerHeight * 0.18).toBeCloseTo(METRICS.tileHeader);
  });

  it("keeps the room a finding needs under its window, and three lines where they are enough", () => {
    const room = (text: string, zoom: number) => {
      const [tern] = placeGroups(pebble((plugin) => { plugin.places[0]!.finding!.text = text; plugin.places[1]!.whole.height = 400; }), "light");
      const { tiles, frames } = placeCanvas([tern!], {}, zoom);
      return (frames[0]!.y + frames[0]!.height - tiles[0]!.y - tiles[0]!.height) * zoom;
    };
    const long = "Pebble Post cuts 60 px off each side. Keep all the words of the picture between 185 and 1315 px.";
    const lines = linesOf(long, 1200 * 0.1 - 18);
    expect(lines).toBeGreaterThan(3);
    expect(room(long, 0.1)).toBeCloseTo(lines * 18 + 20);
    expect(room(long, 0.25)).toBeCloseTo(3 * 18 + 20);
    expect(room("Cut.", 0.1)).toBeCloseTo(3 * 18 + 20);
  });

  it("adds nothing to a project without places", () => {
    expect(placeGroups(NO_PLACES, "both")).toEqual([]);
  });
});
