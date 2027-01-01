import { describe, expect, it } from "vitest";
import { frame, layoutFile } from "./fixtures";
import { placeCanvas, planCanvas } from "./layout";
import { readPageViews, withPages } from "./pages";

const layout = layoutFile({
  widths: [390, 1440],
  screens: [{ name: "home", path: "/", frames: [] }, { name: "docs", path: "/docs", frames: [] }],
  routes: [
    { id: "route-home", title: "/", urlPath: "/" },
    { id: "route-blog", title: "Blog", urlPath: "/blog" },
    { id: "route-docs-search", title: "Search", urlPath: "/docs?q=test" },
  ],
});
const groups = planCanvas({
  frames: [frame("loose/one"), frame("home/hero"), frame("home/nav"), frame("docs/start")], layout, slots: {},
});

describe("canvas pages", () => {
  it("orders design screens and live-only routes by path with unassigned screens last", () => {
    const pages = withPages(groups, layout, {});
    expect(pages.map(({ id }) => id)).toEqual(["home", "route:route-blog", "docs", "route:route-docs-search", "loose"]);
    const { groups: placed } = placeCanvas(pages, {}, 0.1);
    expect(placed[0]?.lineY).toBeNull();
    for (const [index, page] of placed.slice(1).entries()) {
      const previous = placed[index]!;
      const bottom = previous.y + previous.height;
      expect((page.y - bottom) * 0.1).toBeCloseTo(192);
      expect(page.lineY).toBeGreaterThan(bottom);
      expect(page.lineY).toBeLessThan(page.y);
    }
  });

  it("pairs each design width with its live page and keeps individual frames", () => {
    const [home] = withPages(groups, layout, { home: "both", docs: "live" });
    expect(home?.frames[0]?.rows[0]?.map(({ id }) => id)).toEqual([
      "screen:home@390", "live:home@390", "screen:home@1440", "live:home@1440",
    ]);
    expect(home?.frames.slice(1).map(({ sourceId }) => sourceId)).toEqual(["home/hero", "home/nav"]);
    const docs = withPages(groups, layout, { docs: "live" }).find(({ id }) => id === "docs");
    expect(docs?.frames[0]?.rows[0]?.map(({ id, urlPath }) => [id, urlPath])).toEqual([
      ["live:docs@390", "/docs"], ["live:docs@1440", "/docs"],
    ]);
  });

  it("restores only supported views", () => {
    expect(readPageViews('{"home":"both","docs":"live","other":"future"}')).toEqual({ home: "both", docs: "live" });
    expect(readPageViews("null")).toEqual({});
  });
});
