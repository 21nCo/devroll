import { selectionSchema } from "@designplane/core";
import { describe, expect, it } from "vitest";
import { anchorFrameId, anchorTileId, activeVariantsOf, buildChoiceContext, buildMessageContext, buildSelection, choiceMessage, type PickedMessage } from "./comment";
import { anchor, slot, thread, tileSpec } from "./fixtures";

const picked: PickedMessage = {
  type: "picked",
  pageUrl: "http://localhost:5173/__designplane/frame/landing/hero?cta=outline",
  target: {
    selector: "main > h1.title",
    textExcerpt: "Design in the real code",
    boundingBox: { x: 64, y: 120, width: 512, height: 48 },
    sourceLocation: { path: "src/lib/Hero.svelte", line: 12, column: 3 },
  },
};

describe("buildMessageContext", () => {
  it("carries the page, the target, the variants on screen, the tile width and the frame", () => {
    const spec = tileSpec({ id: "landing/hero@768", width: 768, variants: { cta: "solid", nav: "only" } });
    const context = buildMessageContext(spec, picked, [slot("cta", ["solid", "outline"], "solid", "outline")]);
    expect(context).toEqual({
      pageUrl: picked.pageUrl,
      target: picked.target,
      activeVariants: { cta: "outline", nav: "only" },
      viewportWidth: 768,
      surface: { tileId: "landing/hero@768", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte" },
    });
  });

  it("describes a route tile with no frame or file", () => {
    const spec = tileSpec({ id: "route-pricing@390", kind: "route", sourceId: "route-pricing", frameId: null, filePath: null, width: 390 });
    expect(buildMessageContext(spec, picked, []).surface).toEqual({ tileId: "route-pricing@390", frameId: null, filePath: null });
  });

  it("clips long text to what a thread accepts and drops a source position that is not whole and one-based", () => {
    const long: PickedMessage = {
      ...picked,
      target: { ...picked.target, textExcerpt: "x".repeat(500), selector: "a".repeat(3000), sourceLocation: { path: "src/a.svelte", line: 0, column: 2.5 } },
    };
    const context = buildMessageContext(tileSpec(), long, []);
    expect(context.target?.textExcerpt).toHaveLength(200);
    expect(context.target?.selector).toHaveLength(2048);
    expect(context.target?.sourceLocation).toBeNull();
  });

  it("falls back to the variants the tile asked for when the page reported none", () => {
    expect(activeVariantsOf(tileSpec({ variants: { cta: "ghost" } }), [])).toEqual({ cta: "ghost" });
  });
});

describe("buildSelection", () => {
  it("is a record the daemon accepts", () => {
    const selection = buildSelection(tileSpec(), picked, [slot("cta", ["a", "b"])], new Date("2026-03-04T05:06:07.000Z"));
    expect(selectionSchema.parse(selection)).toEqual({
      tileId: "landing/hero@1440", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte", pageUrl: picked.pageUrl,
      viewportWidth: 1440, activeVariants: { cta: "a" }, target: picked.target, at: "2026-03-04T05:06:07.000Z",
    });
  });
});

describe("choose winner", () => {
  it("writes the message the agent gets", () => {
    expect(choiceMessage("cta", "outline")).toBe("Keep outline for cta and remove the other options.");
  });

  it("anchors the thread on the frame with the winner active", () => {
    const context = buildChoiceContext(tileSpec({ variants: { cta: "solid", nav: "only" } }), "cta", "outline");
    expect(context).toEqual({
      pageUrl: null, target: null, activeVariants: { cta: "outline", nav: "only" }, viewportWidth: 1440,
      surface: { tileId: "landing/hero@1440", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte" },
    });
  });
});

describe("anchors", () => {
  it("reads the frame and tile a thread is anchored to", () => {
    const anchored = thread("thread-1", { anchor: anchor("landing/hero@390", "landing/hero", 390) });
    expect(anchorFrameId(anchored)).toBe("landing/hero");
    expect(anchorTileId(anchored)).toBe("landing/hero@390");
  });

  it("is null for a general chat, a route and a surface of another shape", () => {
    expect(anchorFrameId(thread("thread-2"))).toBeNull();
    expect(anchorFrameId(thread("thread-3", { anchor: anchor("route-home@390", null, 390) }))).toBeNull();
    expect(anchorTileId(thread("thread-4", { anchor: { ...anchor("x", null, 390), surface: { tileId: 7 } } }))).toBeNull();
  });
});
