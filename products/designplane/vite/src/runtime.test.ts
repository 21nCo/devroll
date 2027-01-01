import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedParents, canvasOrigins, slotsOfSnapshot, startDesignplaneClient } from "./runtime.js";

describe("slotsOfSnapshot", () => {
  it("keeps the fields the bridge sends", () => {
    const snapshot = {
      schemaVersion: 2,
      slots: [
        { slot: "hero", variants: ["a", "b"], defaultVariant: "a", activeVariant: "b", descriptions: { a: "Plain" }, mounted: 2 },
        { slot: "cta", variants: ["x"], defaultVariant: "x", activeVariant: "x" },
      ],
      warnings: [],
    };
    expect(slotsOfSnapshot(snapshot)).toEqual([
      { slot: "hero", variants: ["a", "b"], defaultVariant: "a", activeVariant: "b", descriptions: { a: "Plain" } },
      { slot: "cta", variants: ["x"], defaultVariant: "x", activeVariant: "x" },
    ]);
  });

  it("leaves out entries of another shape, and reads nothing from a snapshot without slots", () => {
    expect(slotsOfSnapshot({ slots: [null, "hero", { slot: "hero" }, { slot: "hero", variants: [1], defaultVariant: "a", activeVariant: "a" }] })).toEqual([]);
    expect(slotsOfSnapshot({ slots: [{ slot: "hero", variants: ["a"], defaultVariant: "a", activeVariant: "a", descriptions: { a: 1 } }] }))
      .toEqual([{ slot: "hero", variants: ["a"], defaultVariant: "a", activeVariant: "a" }]);
    for (const snapshot of [undefined, null, {}, { slots: "none" }, 7]) expect(slotsOfSnapshot(snapshot)).toEqual([]);
  });
});

describe("canvasOrigins", () => {
  it("accepts the canvas's own address only: another account may listen on the same port of another loopback name", () => {
    expect(canvasOrigins("http://127.0.0.1:4100/")).toEqual(["http://127.0.0.1:4100"]);
  });

  it("accepts only the canvas's own origin elsewhere", () => {
    expect(canvasOrigins("https://canvas.example/project")).toEqual(["https://canvas.example"]);
  });
});

describe("allowedParents", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names the canvas the dev server names", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ canvasUrl: "http://127.0.0.1:4100/" }));
    expect(await allowedParents("/config")).toContain("http://127.0.0.1:4100");
  });

  it("lets no page frame this one when the config cannot be read", async () => {
    const failures = [
      async () => { throw new TypeError("no connection"); },
      async () => new Response("not JSON"),
      async () => Response.json({ canvasUrl: "http://127.0.0.1:4100/" }, { status: 503 }),
      async () => Response.json({ canvasUrl: null }),
      async () => Response.json({ canvasUrl: "not an address" }),
    ];
    for (const failure of failures) {
      vi.stubGlobal("fetch", failure);
      expect(await allowedParents("/config")).toEqual([]);
    }
  });
});

describe("startDesignplaneClient", () => {
  it("does nothing outside a browser", async () => {
    expect(await startDesignplaneClient({ configUrl: "/__designplane/config" })).toBeNull();
  });
});
