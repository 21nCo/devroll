import { describe, expect, it } from "vitest";
import { layoutFileSchema, type LayoutFile } from "./contract.js";
import { layoutWriteOf, layoutWriteSchema, mergeLayoutWrite, type LayoutWrite } from "./layout-write.js";

const stored: LayoutFile = {
  schemaVersion: 1, widths: [390, 1440], routes: [], tiles: { "landing/hero": { hidden: true } },
  screens: [
    { name: "landing", path: "/", frames: ["landing/nav", "landing/hero"] },
    { name: "pricing", title: "Plans", path: "/pricing", frames: ["pricing/table"] },
    { name: "about", frames: ["about/team"] },
  ],
};
const write = (screens: LayoutWrite["screens"], rest: Partial<LayoutWrite> = {}): LayoutWrite => ({ ...stored, ...rest, screens });

describe("a layout write", () => {
  it("is refused when two routes have one id, which the canvas could not tell apart", () => {
    const route = (id: string, urlPath: string) => ({ id, title: urlPath, urlPath });
    expect(layoutFileSchema.safeParse({ ...stored, routes: [route("route-a", "/a"), route("route-b", "/b")] }).success).toBe(true);
    expect(layoutFileSchema.safeParse({ ...stored, routes: [route("route-a", "/a"), route("route-a", "/b")] }).success).toBe(false);
  });

  it("keeps the path of a screen that is sent without one", () => {
    const merged = mergeLayoutWrite(stored, write([{ name: "landing", frames: ["landing/hero", "landing/nav"] }]));
    expect(merged.screens[0]).toEqual({ name: "landing", path: "/", frames: ["landing/hero", "landing/nav"] });
  });

  it("replaces a path with the one it gives, and gives a path to a screen that had none", () => {
    const merged = mergeLayoutWrite(stored, write([{ name: "pricing", path: "/plans", frames: ["pricing/table"] }, { name: "about", path: "/about", frames: ["about/team"] }]));
    expect(merged.screens.slice(0, 2)).toEqual([{ name: "pricing", path: "/plans", frames: ["pricing/table"] }, { name: "about", path: "/about", frames: ["about/team"] }]);
  });

  it("takes a path away with null, and never stores null", () => {
    const merged = mergeLayoutWrite(stored, write([{ name: "landing", path: null, frames: ["landing/nav"] }, { name: "about", path: null, frames: [] }]));
    expect(merged.screens[0]).toEqual({ name: "landing", frames: ["landing/nav"] });
    expect(merged.screens[1]).toEqual({ name: "about", frames: [] });
    expect(JSON.stringify(merged)).not.toContain("null");
    expect(layoutFileSchema.safeParse(merged).success).toBe(true);
  });

  it("keeps the screens it leaves out as they are stored, after the ones it names", () => {
    const merged = mergeLayoutWrite(stored, write([{ name: "about", frames: ["about/team"] }], { widths: [768] }));
    expect(merged).toEqual({ ...stored, widths: [768], screens: [stored.screens[2], stored.screens[0], stored.screens[1]] });
    expect(mergeLayoutWrite(stored, write([])).screens).toEqual(stored.screens);
  });

  it("is the whole layout when nothing is stored, and sets a new screen's path", () => {
    const merged = mergeLayoutWrite(null, write([{ name: "blog", path: "/blog", frames: [] }, { name: "docs", frames: [] }, { name: "faq", path: null, frames: [] }]));
    expect(merged.screens).toEqual([{ name: "blog", path: "/blog", frames: [] }, { name: "docs", frames: [] }, { name: "faq", frames: [] }]);
  });

  it("leaves a path two screens would share for the layout schema to refuse", () => {
    // Landing is left out, so it keeps "/": about cannot take it.
    const merged = mergeLayoutWrite(stored, write([{ name: "about", path: "/", frames: [] }]));
    expect(layoutFileSchema.safeParse(merged).error?.issues[0]?.message).toBe("Screens about and landing have the same path /");
    const moved = mergeLayoutWrite(stored, write([{ name: "about", path: "/", frames: [] }, { name: "landing", path: null, frames: [] }]));
    expect(layoutFileSchema.safeParse(moved).success).toBe(true);
  });

  it("refuses a path the layout would refuse, and anything but a string or null", () => {
    expect(layoutWriteSchema.safeParse(write([{ name: "landing", path: null, frames: [] }])).success).toBe(true);
    for (const path of ["/pricing?plan=pro", "pricing", "", 3]) {
      expect(layoutWriteSchema.safeParse({ ...stored, screens: [{ name: "landing", path, frames: [] }] }).success, String(path)).toBe(false);
    }
    expect(layoutWriteSchema.safeParse({ ...stored, widths: [] }).success).toBe(false);
  });

  it("stores exactly a layout when every screen without a path is sent with null", () => {
    const next: LayoutFile = { ...stored, screens: [{ name: "landing", frames: ["landing/nav"] }, stored.screens[1]!] };
    expect(layoutWriteOf(next).screens).toEqual([{ name: "landing", path: null, frames: ["landing/nav"] }, stored.screens[1]]);
    expect(mergeLayoutWrite(stored, layoutWriteOf(next)).screens).toEqual([...next.screens, stored.screens[2]]);
  });
});
