import type { PagePart } from "@designplane/core";
import type { IterationClient } from "@devroll/iteration/client";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { placeCanvas } from "../canvas/layout";
import Tile from "../canvas/Tile.svelte";
import { createApi } from "../lib/api";
import type { EventStream } from "../lib/events";
import { shortcutFor } from "../lib/keyboard";
import { viewStorage } from "../lib/view";
import { Workspace } from "../state/workspace.svelte";
import { behind, boardMarks, placeTags, sizeText, TAG_HEIGHT, type Tag } from "./marks";
import { placeGroups } from "./plan";
import { pebble } from "./test-support";

const ORIGIN = "http://localhost:5173";
const ROOM = { width: 600, height: 600 };
const CARD = { width: 1200, height: 630 };
type Cut = [number, number, number, number];
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height, corners: [0, 0, 0, 0] as Cut });
const picture = (x: number, y: number, width: number, height: number, tag?: PagePart["tag"], cut: Cut = [0, 0, 0, 0]): PagePart =>
  ({ ...box(x, y, width, height), covers: false, asset: { type: "card", width, height, cut }, ...(tag ? { tag } : {}) });
const over = (x: number, y: number, width: number, height: number): PagePart => ({ ...box(x, y, width, height), covers: true, asset: null });
const place = (parts: PagePart[], room = ROOM) => placeTags(parts, room, () => CARD, (text) => text.length * 6);

function workspace(change?: Parameters<typeof pebble>[0], storage: Parameters<typeof viewStorage>[0] = {}, keep = vi.fn()) {
  const ws = new Workspace({ api: createApi({ key: "key" }), events: {} as EventStream, client: {} as IterationClient, storage: viewStorage(storage, keep) });
  ws.project.apply({ type: "places.changed", places: pebble(change) });
  return ws;
}

describe("the size of a picture", () => {
  it("says what is cut off, in pixels of the file", () => {
    const size = { width: 598, height: 239 };
    expect(sizeText({ type: "card", ...size, cut: [0, 0, 0, 0] }, CARD)).toEqual(["598 × 239"]);
    expect(sizeText({ type: "card", ...size, cut: [0, 0.05, 0, 0.05] }, CARD)[0]).toBe("598 × 239, 60 px of the file cut left and right");
    expect(sizeText({ type: "card", ...size, cut: [0, 0.1, 0.1, 0] }, CARD)[0]).toBe("598 × 239, 120 px of the file cut right, 63 px of the file cut bottom");
    expect(sizeText({ type: "gone", ...size, cut: [0, 0.05, 0, 0.05] }, undefined)).toEqual(["598 × 239"]);
  });
});

describe("where a size tag stands", () => {
  const at = (tag?: PagePart["tag"], ...more: PagePart[]) => place([picture(100, 100, 200, 100, tag), ...more])[0];

  it("is below at the left, or where the page says", () => {
    const width = 9 * 6 + 10;
    expect(at()).toEqual({ text: "200 × 100", x: 100, y: 203, width });
    expect(at("end")).toMatchObject({ x: 300 - width, y: 203 });
    expect(at("beside")).toMatchObject({ x: 303, y: 200 - TAG_HEIGHT });
    expect(at("above")).toMatchObject({ x: 100, y: 97 - TAG_HEIGHT });
    expect(at("none")).toBeUndefined();
  });

  it("is right of a marked part that lies there, and gives up the longer text for want of room", () => {
    expect(at(undefined, over(90, 170, 80, 80))).toMatchObject({ x: 173, y: 203 });
    expect(place([picture(0, 0, 200, 100, undefined, [0, 0.1, 0, 0.1])], { width: 200, height: 200 })[0]?.text).toBe("200 × 100");
    expect(place([picture(0, 0, 200, 100)], { width: 200, height: 110 })).toEqual([]);
  });

  it("is left out for an asset narrower than 60 px", () => {
    expect(place([picture(100, 100, 59, 59)])).toEqual([]);
    expect(place([picture(100, 100, 60, 60)])).toHaveLength(1);
  });

  it("lies over no asset, marked part or other tag, wherever they are", () => {
    const tags = ["end", "beside", "above", undefined] as const;
    // The same numbers in every run.
    let seed = 7;
    const next = (most: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % most; };
    let count = 0;
    for (let run = 0; run < 300; run += 1) {
      const parts = Array.from({ length: 8 }, (_, index) => (index % 3 === 2 ? over(next(500), next(500), 20 + next(90), 10 + next(60)) : picture(next(500), next(500), 40 + next(120), 20 + next(90), tags[next(4)])));
      const placed = place(parts);
      count += placed.length;
      const boxes = placed.map((tag: Tag) => ({ ...tag, height: TAG_HEIGHT }));
      boxes.forEach((tag, index) => {
        for (const other of [...parts, ...boxes.slice(index + 1)]) {
          expect(tag.x >= other.x + other.width || other.x >= tag.x + tag.width || tag.y >= other.y + other.height || other.y >= tag.y + tag.height).toBe(true);
        }
      });
    }
    expect(count).toBeGreaterThan(300);
  });
});

describe("the outline of a picture", () => {
  it("goes behind a picture that lies over it, and only there", () => {
    const wide = picture(0, 0, 400, 100);
    const face: PagePart = { ...picture(20, 60, 80, 80), covers: true, corners: [40, 40, 40, 40] };
    expect(behind(wide, [wide, face, over(0, 0, 400, 20)])).toBe('path(evenodd, "M0 0H406V106H0ZM63 60H63A43 43 0 0 1 106 103V103A43 43 0 0 1 63 146H63A43 43 0 0 1 20 103V103A43 43 0 0 1 63 60Z")');
    expect(behind(face, [wide, face])).toBeNull();
    expect(behind(wide, [wide, over(0, 0, 400, 20), { ...face, y: 200 }])).toBeNull();
  });
});

describe("the marks on the board", () => {
  const labels = (change?: Parameters<typeof pebble>[0]) => boardMarks(pebble(change).plugins[0]!.plugin, "card").map(({ label }) => label);

  it("are those of the asset and of every place, and go with their place", () => {
    expect(labels()).toEqual(["A small card shows only this square", "Cut in Pebble Post", "Under the title"]);
    expect(labels((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "post"); })).toEqual(["A small card shows only this square"]);
    expect(labels((plugin) => { plugin.places = plugin.places.filter(({ id }) => id !== "notes"); })).toHaveLength(3);
  });

  it("lie at their numbers, with their meaning as text, only while they are shown", async () => {
    const ws = workspace((plugin) => { plugin.assets[0]!.marks![0]!.label = "Only <b>this</b>"; });
    const tile = () => ws.layout.tiles.find(({ spec }) => spec.asset?.type === "card")!;
    const props = () => ({ ws, box: tile(), origin: ORIGIN, live: false });
    const { container, getByText, rerender } = render(Tile, props());
    expect(container.querySelector("svg .keep, ul")).toBeNull();
    ws.setPlaceMarks(true);
    await rerender(props());
    const cut = container.querySelector("rect.cut")!;
    expect(["x", "y", "width", "height"].map((name) => cut.getAttribute(name))).toEqual(["0", "0", "60", "630"]);
    expect(container.querySelector("rect.cover")!.getAttribute("rx")).toBe("8");
    expect(getByText("Only <b>this</b>")).toBeTruthy();
    expect(container.querySelector("li b")).toBeNull();
  });

  it("have room for their notes, under a wide asset and beside a small one", () => {
    const mark = { label: "Shown as a circle in every list of the shore", kind: "keep", x: 0, y: 0, width: 48, height: 48, radius: 24 } as const;
    const [tern] = placeGroups(pebble((plugin) => { plugin.assets.find(({ id }) => id === "badge")!.marks = [mark]; }), "both", {}, true);
    for (const zoom of [0.1, 0.25, 1]) {
      const { tiles } = placeCanvas([tern!], {}, zoom);
      const board = tiles.filter(({ spec }) => spec.asset);
      const badges = board.filter(({ spec }) => spec.asset!.type === "badge");
      expect(badges).toHaveLength(2);
      if (badges[0]!.y === badges[1]!.y) expect((badges[1]!.x - badges[0]!.x) * zoom).toBeGreaterThan(mark.label.length * 7);
      const card = board.find(({ spec }) => spec.asset!.type === "card")!;
      const below = board.filter(({ y }) => y > card.y).map(({ y }) => y);
      if (below.length > 0) expect((Math.min(...below) - card.y - card.height) * zoom).toBeGreaterThan(3 * 18);
    }
  });
});

describe("the marks on the page of a place", () => {
  it("are drawn where the page says, until it was left, and for no other page", async () => {
    const ws = workspace(undefined, { placeMarks: true });
    const id = "place:pebble/post/tern@1200~light";
    const { container } = render(Tile, { ws, box: ws.tile(id)!, origin: ORIGIN, live: true });
    const iframe = container.querySelector("iframe")!;
    const nonce = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get("dp")!;
    const say = async (body: object, as = nonce) => {
      window.dispatchEvent(new MessageEvent("message", { data: { dp: 1, nonce: as, ...body }, origin: ORIGIN, source: iframe.contentWindow }));
      await tick();
    };
    const shown = () => container.querySelectorAll(".part").length;
    await say({ type: "ready", capabilities: [], slots: [], documentHeight: 760, title: "", pageUrl: ORIGIN });
    ws.tiles.update(id, null, { ...ws.tiles.runtime(id), status: "ready" });
    const parts = [picture(320, 100, 560, 294, "end"), over(332, 350, 200, 26)];
    await say({ type: "marks", parts }, "another");
    expect(shown()).toBe(0);
    await say({ type: "marks", parts });
    expect(shown()).toBe(2);
    expect((container.querySelector('.part[data-asset="card"]') as HTMLElement).style.left).toBe("317px");
    await say({ type: "marks", parts: Array.from({ length: 101 }, () => parts[0]) });
    expect(shown()).toBe(2);
    ws.setPlaceMarks(false);
    await tick();
    expect(shown()).toBe(0);
    ws.setPlaceMarks(true);
    await say({ type: "marks", parts: [] });
    expect(shown()).toBe(0);
  });
});

describe("the choice", () => {
  it("is kept beside the colours, and G is its key", () => {
    const keep = vi.fn();
    const ws = workspace(undefined, { placeTheme: "dark", placeMarks: true }, keep);
    expect([ws.placeTheme, ws.placeMarks]).toEqual(["dark", true]);
    ws.setPlaceMarks(false);
    expect(keep).toHaveBeenCalledWith({ placeMarks: false });
    expect(workspace().placeMarks).toBe(false);
    expect(shortcutFor({ key: "g" })).toBe("marks");
    expect(shortcutFor({ key: "g", metaKey: true })).toBeNull();
  });
});
