import { layoutFileSchema } from "@designplane/core";
import { describe, expect, it } from "vitest";
import { frame, layoutFile, slot } from "./fixtures";
import {
  capRows, clampTileHeight, DEFAULT_TILE_HEIGHT, emptyLayout, frameRows, MAX_TILE_HEIGHT, MAX_TILES_PER_FRAME, METRICS, MIN_TILE_HEIGHT,
  placeCanvas, planCanvas, readScreenPath, ROUTES_GROUP, routeTileForPath, screenPathOf, screenTile, screenVariants, widthsFor, withFrameMoved, withHidden,
  withRoute, withScreenPath, withWidthToggled,
} from "./layout";

const hero = frame("landing/hero");
const pricing = frame("landing/pricing");
const loose = frame("_/button");

describe("planCanvas", () => {
  it("groups frames by screen in the layout file's order and appends frames the file does not list", () => {
    const layout = layoutFile({ screens: [{ name: "landing", title: "Landing page", frames: ["landing/pricing", "landing/hero", "landing/gone"] }] });
    const groups = planCanvas({ frames: [hero, pricing, loose], layout, slots: {} });
    expect(groups.map(({ id, title }) => [id, title])).toEqual([["landing", "Landing page"], ["_", "Frames"], [ROUTES_GROUP, "App routes"]]);
    expect(groups[0]?.frames.map(({ sourceId }) => sourceId)).toEqual(["screen:landing", "landing/pricing", "landing/hero"]);
    expect(groups[1]?.frames.map(({ sourceId }) => sourceId)).toEqual(["_/button"]);
  });

  it("gives each frame one tile per width, with ids that survive a reload", () => {
    const [group] = planCanvas({ frames: [hero], layout: layoutFile(), slots: {} });
    const rows = group?.frames[0]?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.map(({ id, width }) => [id, width])).toEqual([["landing/hero@390", 390], ["landing/hero@768", 768], ["landing/hero@1440", 1440]]);
  });

  it("uses the default widths without a layout file and a frame's own widths when it has them", () => {
    expect(widthsFor(null, "landing/hero")).toEqual([390, 768, 1440]);
    const layout = layoutFile({ widths: [768, 390], tiles: { "landing/hero": { widths: [1280, 320, 320] } } });
    expect(widthsFor(layout, "landing/pricing")).toEqual([390, 768]);
    expect(widthsFor(layout, "landing/hero")).toEqual([320, 1280]);
  });

  it("leaves hidden frames and routes out", () => {
    const layout = layoutFile({
      routes: [{ id: "route-home", title: "Home", urlPath: "/" }, { id: "route-pricing", title: "Pricing", urlPath: "/pricing" }],
      tiles: { "landing/hero": { hidden: true }, "route-home": { hidden: true } },
    });
    const groups = planCanvas({ frames: [hero, pricing], layout, slots: {} });
    expect(groups.flatMap(({ frames }) => frames.map(({ sourceId }) => sourceId))).toEqual(["screen:landing", "landing/pricing", "route-pricing"]);
  });

  it("starts a screen of several frames with its whole page at every width", () => {
    const layout = layoutFile({ widths: [390, 1440], screens: [{ name: "landing", title: "Landing page", frames: ["landing/pricing", "landing/hero"] }] });
    const [landing, loner] = planCanvas({ frames: [hero, pricing, loose], layout, slots: {} });
    const whole = landing?.frames[0];
    expect(whole).toMatchObject({ sourceId: "screen:landing", frame: null, route: null, move: null, variantSlot: null, screen: { name: "landing", title: "Landing page", frameCount: 2 } });
    expect(whole?.rows).toEqual([[390, 1440].map((width) => ({
      id: `screen:landing@${width}`, kind: "screen", sourceId: "screen:landing", frameId: null, filePath: null,
      name: "Landing page", urlPath: "/__designplane/screen/landing", width, variants: {}, variantLabel: null,
    }))]);
    // One frame is its own whole screen.
    expect(loner?.frames.map(({ sourceId }) => sourceId)).toEqual(["_/button"]);
  });

  it("hides a screen's whole page, gives it its own widths and shows it alone in a focus view", () => {
    const hidden = planCanvas({ frames: [hero, pricing], layout: layoutFile({ tiles: { "screen:landing": { hidden: true } } }), slots: {} });
    expect(hidden[0]?.frames.map(({ sourceId }) => sourceId)).toEqual(["landing/hero", "landing/pricing"]);
    const narrow = planCanvas({ frames: [hero, pricing], layout: layoutFile({ tiles: { "screen:landing": { widths: [390] } } }), slots: {} });
    expect(narrow[0]?.frames[0]?.rows.flat().map(({ id }) => id)).toEqual(["screen:landing@390"]);
    const focused = planCanvas({ frames: [hero, pricing], layout: layoutFile(), slots: {}, focus: "screen:landing" });
    expect(focused.map(({ frames }) => frames.map(({ sourceId }) => sourceId))).toEqual([["screen:landing"]]);
    // Hidden frames are still on the page, so the whole screen stays while one frame is shown.
    const one = planCanvas({ frames: [hero, pricing], layout: layoutFile({ tiles: { "landing/hero": { hidden: true } } }), slots: {} });
    expect(one[0]?.frames[0]?.screen?.frameCount).toBe(2);
  });

  it("asks a whole screen for the chosen variant of each slot its frames have, and leaves defaults to the page", () => {
    const slots = { "landing/hero": [slot("cta", ["solid", "ghost"])], "landing/pricing": [slot("plans", ["two", "three"], "three")] };
    expect(screenVariants([hero, pricing], slots)).toEqual({});
    expect(screenVariants([hero, pricing], slots, { cta: "ghost", plans: "gone", other: "x" })).toEqual({ cta: "ghost" });
    expect(screenVariants([hero, pricing], slots, { cta: "solid", plans: "two" })).toEqual({ plans: "two" });
    expect(screenVariants([hero, pricing], {}, { cta: "ghost" })).toEqual({});
    const [group] = planCanvas({ frames: [hero, pricing], layout: layoutFile(), slots, choice: { cta: "ghost" } });
    expect(group?.frames[0]?.rows.flat().map(({ variants }) => variants)).toEqual(Array.from({ length: 3 }, () => ({ cta: "ghost" })));
  });

  it("says which way each frame can move among the frames its screen shows", () => {
    const cta = frame("landing/cta");
    const layout = layoutFile({ screens: [{ name: "landing", frames: ["landing/hero", "landing/pricing", "landing/cta"] }] });
    const moves = (plans: ReturnType<typeof planCanvas>) => plans[0]?.frames.filter(({ frame: each }) => each !== null).map(({ sourceId, move }) => [sourceId, move?.up, move?.down]);
    expect(moves(planCanvas({ frames: [cta, hero, pricing, loose], layout, slots: {} }))).toEqual([
      ["landing/hero", false, true], ["landing/pricing", true, true], ["landing/cta", true, false],
    ]);
    expect(planCanvas({ frames: [loose], layout, slots: {} })[0]?.frames[0]?.move).toEqual({ up: false, down: false });
    expect(planCanvas({ frames: [hero, pricing], layout, slots: {}, focus: "landing/hero" })[0]?.frames[0]?.move).toBeNull();
  });

  it("puts route tiles in a last group that exists even when empty", () => {
    const layout = layoutFile({ widths: [390, 1440], routes: [{ id: "route-pricing", title: "Pricing", urlPath: "/pricing" }] });
    const groups = planCanvas({ frames: [hero], layout, slots: {} });
    const routes = groups.at(-1);
    expect(routes?.id).toBe(ROUTES_GROUP);
    expect(routes?.frames[0]?.rows[0]?.map(({ id, kind, frameId, urlPath }) => [id, kind, frameId, urlPath])).toEqual([
      ["route-pricing@390", "route", null, "/pricing"], ["route-pricing@1440", "route", null, "/pricing"],
    ]);
    expect(planCanvas({ frames: [], layout: null, slots: {} }).map(({ id, frames }) => [id, frames.length])).toEqual([[ROUTES_GROUP, 0]]);
  });

  it("shows one frame alone, with every tile, in a focus view", () => {
    const variants = Array.from({ length: 14 }, (_, index) => `v${index}`);
    const slots = { "landing/hero": [slot("cta", variants)] };
    const capped = planCanvas({ frames: [hero, pricing], layout: layoutFile(), slots });
    const plan = capped[0]?.frames.find(({ sourceId }) => sourceId === "landing/hero");
    expect(plan?.rows.flat()).toHaveLength(MAX_TILES_PER_FRAME);
    expect(plan?.moreCount).toBe(3 + 13 - MAX_TILES_PER_FRAME);

    const focused = planCanvas({ frames: [hero, pricing], layout: layoutFile(), slots, focus: "landing/hero" });
    expect(focused).toHaveLength(1);
    expect(focused[0]?.frames).toHaveLength(1);
    expect(focused[0]?.frames[0]?.rows.flat()).toHaveLength(16);
    expect(focused[0]?.frames[0]?.moreCount).toBe(0);
  });
});

describe("frameRows", () => {
  it("has no variant rows for a frame whose slots have one variant each", () => {
    const { rows, variantSlot } = frameRows(hero, [390, 1440], [slot("cta", ["a"])]);
    expect(variantSlot).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[0]?.variants).toEqual({ cta: "a" });
    expect(rows[0]?.[0]?.variantLabel).toBeNull();
  });

  it("shows the default variant at every width and each other variant of the first multi-variant slot at the widest", () => {
    const slots = [slot("nav", ["only"]), slot("cta", ["solid", "outline", "ghost"], "outline"), slot("badge", ["new", "beta"])];
    const { rows, variantSlot } = frameRows(hero, [390, 768, 1440], slots);
    expect(variantSlot).toEqual({ slot: "cta", variants: ["solid", "outline", "ghost"], defaultVariant: "outline" });
    expect(rows.map((row) => row.map(({ id }) => id))).toEqual([
      ["landing/hero@390", "landing/hero@768", "landing/hero@1440"],
      ["landing/hero@1440~solid"],
      ["landing/hero@1440~ghost"],
    ]);
    // Every tile names every slot, the default included, so no tile falls back to a stored choice.
    expect(rows[0]?.[2]?.variants).toEqual({ nav: "only", cta: "outline", badge: "new" });
    expect(rows[1]?.[0]?.variants).toEqual({ nav: "only", cta: "solid", badge: "new" });
    expect(rows.map((row) => row[0]?.variantLabel)).toEqual(["outline", "solid", "ghost"]);
  });

  it("caps rows and counts what was left out", () => {
    const { rows } = frameRows(hero, [390, 768, 1440], [slot("cta", ["a", "b", "c", "d"])]);
    const capped = capRows(rows, 4);
    expect(capped.rows.map((row) => row.length)).toEqual([3, 1]);
    expect(capped.moreCount).toBe(2);
  });
});

describe("placeCanvas", () => {
  it("lays tiles out in rows, left to right at their exact widths", () => {
    const groups = planCanvas({ frames: [hero], layout: layoutFile({ widths: [390, 768] }), slots: {} });
    const placed = placeCanvas(groups, { "landing/hero@390": 900, "landing/hero@768": 500 });
    const [narrow, wide] = placed.tiles;
    const top = METRICS.groupTitle + METRICS.frameHeader;
    expect(narrow).toMatchObject({ x: 0, y: top, width: 390, pageHeight: 900, height: 900 + METRICS.tileHeader });
    expect(wide).toMatchObject({ x: 390 + METRICS.tileGap, y: top, width: 768, pageHeight: 500 });
    expect(placed.frames[0]).toMatchObject({ x: 0, y: METRICS.groupTitle, width: 390 + METRICS.tileGap + 768, height: METRICS.frameHeader + METRICS.tileHeader + 900 });
    expect(placed.bounds.width).toBe(390 + METRICS.tileGap + 768);
  });

  it("stacks variant rows, frames and groups without overlap", () => {
    const layout = layoutFile({ widths: [390], routes: [{ id: "route-home", title: "Home", urlPath: "/" }], tiles: { "screen:landing": { hidden: true } } });
    const groups = planCanvas({ frames: [hero, pricing], layout, slots: { "landing/hero": [slot("cta", ["a", "b"])] } });
    const placed = placeCanvas(groups, {});
    const boxes = placed.tiles.map(({ y, height }) => [y, y + height] as const);
    for (let index = 1; index < boxes.length; index += 1) {
      expect(boxes[index]![0]).toBeGreaterThan(boxes[index - 1]![1]);
    }
    const tileHeight = METRICS.tileHeader + DEFAULT_TILE_HEIGHT;
    const heroBottom = METRICS.groupTitle + METRICS.frameHeader + tileHeight + METRICS.rowGap + tileHeight;
    expect(placed.frames[1]?.y).toBe(heroBottom + METRICS.frameGap);
    expect(placed.groups[1]?.y).toBe(placed.groups[0]!.y + placed.groups[0]!.height + METRICS.groupGap);
    expect(placed.bounds.height).toBe(placed.groups[1]!.y + placed.groups[1]!.height);
  });

  it("clamps a tile's height between 48 and 4000 and uses a default before the page reports one", () => {
    expect(clampTileHeight(undefined)).toBe(DEFAULT_TILE_HEIGHT);
    expect(clampTileHeight(12)).toBe(MIN_TILE_HEIGHT);
    expect(clampTileHeight(90_000)).toBe(MAX_TILE_HEIGHT);
    expect(clampTileHeight(812.2)).toBe(813);
  });

  it("gives the title and header rows their size in screen pixels at the zoom it lays out for", () => {
    const groups = planCanvas({ frames: [hero], layout: layoutFile({ widths: [390] }), slots: {} });
    const placed = placeCanvas(groups, { "landing/hero@390": 900 }, 0.25);
    expect(placed.groups[0]).toMatchObject({ y: 0, titleHeight: METRICS.groupTitle * 4 });
    expect(placed.frames[0]).toMatchObject({ y: METRICS.groupTitle * 4, headerHeight: METRICS.frameHeader * 4 });
    expect(placed.tiles[0]).toMatchObject({
      y: (METRICS.groupTitle + METRICS.frameHeader) * 4, headerHeight: METRICS.tileHeader * 4, pageHeight: 900, height: 900 + METRICS.tileHeader * 4,
    });
    expect(placeCanvas(groups, {}, 0).tiles[0]?.headerHeight).toBe(METRICS.tileHeader);
  });

  it("is empty for no groups", () => {
    expect(placeCanvas([], {})).toEqual({ groups: [], frames: [], tiles: [], bounds: { x: 0, y: 0, width: 0, height: 0 } });
  });
});

describe("layout file edits", () => {
  it("makes a route tile with an id the contract accepts", () => {
    expect(routeTileForPath(" /pricing ", [])).toEqual({ id: "route-pricing", title: "/pricing", urlPath: "/pricing" });
    expect(routeTileForPath("/\\\\other.example", [])).toBeNull();
    expect(routeTileForPath("/", [])?.id).toBe("route-home");
    expect(routeTileForPath("/Blog/2026/Hello_World?draft=1", [])?.id).toBe("route-blog-2026-hello-world-draft-1");
    const long = routeTileForPath(`/${"segment-".repeat(30)}`, []);
    const withRoutes = withRoute(emptyLayout(), long!);
    expect(layoutFileSchema.safeParse(withRoutes).success).toBe(true);
  });

  it("gives a second route for the same slug its own id", () => {
    const first = routeTileForPath("/pricing", [])!;
    const second = routeTileForPath("/pricing/", [first])!;
    expect(second.id).toBe("route-pricing-2");
    expect(routeTileForPath("/Pricing", [first, second])?.id).toBe("route-pricing-3");
  });

  it("refuses a path that is not a path on the app", () => {
    for (const path of ["", "pricing", "//other.example/x", "/a b", "https://other.example"]) expect(routeTileForPath(path, [])).toBeNull();
  });

  it("hides and shows a frame without losing its width override", () => {
    const layout = layoutFile({ tiles: { "landing/hero": { widths: [390] } } });
    const hidden = withHidden(layout, "landing/hero", true);
    expect(hidden.tiles["landing/hero"]).toEqual({ widths: [390], hidden: true });
    expect(withHidden(hidden, "landing/hero", false).tiles["landing/hero"]).toEqual({ widths: [390] });
    const plain = withHidden(withHidden(layoutFile(), "landing/pricing", true), "landing/pricing", false);
    expect(plain.tiles).toEqual({});
  });

  it("moves a frame up and down in its screen, past hidden frames, and keeps the rest of the layout", () => {
    const cta = frame("landing/cta");
    const frames = [cta, hero, pricing, loose];
    const layout = layoutFile({
      screens: [{ name: "landing", title: "Landing page", frames: ["landing/hero", "landing/pricing"] }, { name: "_", frames: ["_/button"] }],
      tiles: { "landing/pricing": { hidden: true } },
    });
    // The canvas shows hero, (pricing hidden), cta: cta is not listed yet and comes last.
    const up = withFrameMoved(layout, frames, "landing/cta", -1);
    expect(up.screens).toEqual([{ name: "landing", title: "Landing page", frames: ["landing/cta", "landing/hero", "landing/pricing"] }, { name: "_", frames: ["_/button"] }]);
    expect(up.tiles).toEqual(layout.tiles);
    expect(layoutFileSchema.safeParse(up).success).toBe(true);
    expect(withFrameMoved(layout, frames, "landing/hero", 1).screens[0]?.frames).toEqual(["landing/pricing", "landing/cta", "landing/hero"]);
    expect(withFrameMoved(up, frames, "landing/cta", 1).screens[0]?.frames).toEqual(["landing/hero", "landing/cta", "landing/pricing"]);
  });

  it("leaves the layout alone when a frame cannot move, and lists a screen the file did not have", () => {
    const layout = layoutFile({ screens: [{ name: "landing", frames: ["landing/hero", "landing/pricing"] }] });
    expect(withFrameMoved(layout, [hero, pricing], "landing/hero", -1)).toBe(layout);
    expect(withFrameMoved(layout, [hero, pricing], "landing/pricing", 1)).toBe(layout);
    expect(withFrameMoved(layout, [hero, pricing], "landing/gone", 1)).toBe(layout);
    expect(withFrameMoved(layout, [hero, pricing, loose], "_/button", 1)).toBe(layout);
    expect(withFrameMoved(emptyLayout(), [hero, pricing], "landing/pricing", -1).screens).toEqual([{ name: "landing", frames: ["landing/pricing", "landing/hero"] }]);
  });

  it("turns a width on and off but keeps at least one", () => {
    const layout = layoutFile({ widths: [390, 1440] });
    expect(withWidthToggled(layout, 768).widths).toEqual([390, 768, 1440]);
    expect(withWidthToggled(layout, 390).widths).toEqual([1440]);
    expect(withWidthToggled(layoutFile({ widths: [390] }), 390).widths).toEqual([390]);
  });
});

describe("screen paths", () => {
  const table = frame("pricing/table");
  const layout = layoutFile({ screens: [{ name: "landing", title: "Landing page", path: "/", frames: ["landing/hero"] }, { name: "pricing", frames: ["pricing/table"] }] });

  it("reads the path the owner typed, without its trailing slash", () => {
    expect(readScreenPath(" /pricing/ ", layout, "pricing")).toEqual({ path: "/pricing" });
    expect(readScreenPath("/", layout, "landing")).toEqual({ path: "/" });
    expect(readScreenPath("  ", layout, "landing")).toEqual({ path: null });
    expect(readScreenPath("/docs/start", null, "docs")).toEqual({ path: "/docs/start" });
  });

  it("says why a path cannot be used", () => {
    expect(readScreenPath("pricing", layout, "pricing")).toEqual({ problem: expect.stringContaining("starts with /") });
    expect(readScreenPath("/pricing?plan=pro", layout, "pricing")).toEqual({ problem: expect.stringContaining("no query") });
    expect(readScreenPath("/pricing#faq", layout, "pricing")).toEqual({ problem: expect.stringContaining("no query") });
    expect(readScreenPath("/two words", layout, "pricing")).toEqual({ problem: expect.stringContaining("no query") });
    expect(readScreenPath("//evil.example", layout, "pricing")).toEqual({ problem: expect.any(String) });
    expect(readScreenPath(`/${"a".repeat(600)}`, layout, "pricing")).toEqual({ problem: "This path is too long." });
    expect(readScreenPath("/", layout, "pricing")).toEqual({ problem: "The landing screen already has /." });
    expect(readScreenPath("//", layout, "pricing")).toEqual({ problem: expect.any(String) });
  });

  it("stores a path on its screen, takes it away, and lists a screen the file did not have", () => {
    expect(screenPathOf(layout, "landing")).toBe("/");
    expect(screenPathOf(layout, "pricing")).toBeNull();
    expect(screenPathOf(null, "landing")).toBeNull();

    const set = withScreenPath(layout, [hero, table], "pricing", "/pricing");
    expect(set.screens).toEqual([{ name: "landing", title: "Landing page", path: "/", frames: ["landing/hero"] }, { name: "pricing", frames: ["pricing/table"], path: "/pricing" }]);
    expect(layoutFileSchema.safeParse(set).success).toBe(true);
    expect(withScreenPath(set, [hero, table], "landing", null).screens[0]).toEqual({ name: "landing", title: "Landing page", frames: ["landing/hero"] });
    expect(withScreenPath(emptyLayout(), [hero, pricing, table], "landing", "/").screens).toEqual([{ name: "landing", frames: ["landing/hero", "landing/pricing"], path: "/" }]);
    expect(layoutFileSchema.safeParse(withScreenPath(set, [hero, table], "landing", "/pricing")).success).toBe(false);
  });

  it("finds the tile that stands for a screen: its whole page, else its first frame, at the asked width or the widest", () => {
    const groups = planCanvas({ frames: [hero, pricing, table], layout: layoutFile({ widths: [390, 1440] }), slots: {} });
    expect(screenTile(groups, "landing", 390)?.id).toBe("screen:landing@390");
    expect(screenTile(groups, "landing", 768)?.id).toBe("screen:landing@1440");
    expect(screenTile(groups, "pricing", 1440)?.id).toBe("pricing/table@1440");
    expect(screenTile(groups, "missing", 1440)).toBeNull();
    const hidden = planCanvas({ frames: [hero, pricing, table], layout: layoutFile({ tiles: { "screen:landing": { hidden: true }, "pricing/table": { hidden: true } } }), slots: {} });
    expect(screenTile(hidden, "landing", 1440)?.id).toBe("landing/hero@1440");
    expect(screenTile(hidden, "pricing", 1440)).toBeNull();
  });
});
