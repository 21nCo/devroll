// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { nearestStampedLocation, parseStampedLocation, readStampedLocation } from "./target.js";

describe("parseStampedLocation", () => {
  it("reads path:line:column, keeping colons in the path", () => {
    expect(parseStampedLocation("src/App.tsx:12:5")).toEqual({ path: "src/App.tsx", line: 12, column: 5 });
    expect(parseStampedLocation("src/a:b.svelte:1:1")).toEqual({ path: "src/a:b.svelte", line: 1, column: 1 });
  });

  it("returns null for anything else", () => {
    for (const value of [null, "", "src/App.tsx", "src/App.tsx:12", ":12:5", "src/App.tsx:0:5", "src/App.tsx:12:-1", "src/App.tsx:1e2:5", "src/App.tsx:12:5x"]) {
      expect(parseStampedLocation(value), String(value)).toBeNull();
    }
  });
});

describe("nearestStampedLocation", () => {
  it("takes the nearest stamp the parser accepts, the element's own first", () => {
    document.body.innerHTML = '<section data-iterbar-src="src/Page.svelte:3:1"><div data-iterbar-src="broken"><b id="inner">x</b></div></section>';
    const inner = document.getElementById("inner")!;
    expect(readStampedLocation(inner)).toEqual({ path: "src/Page.svelte", line: 3, column: 1 });
    inner.setAttribute("data-iterbar-src", "src/Bold.svelte:9:2");
    expect(readStampedLocation(inner)).toEqual({ path: "src/Bold.svelte", line: 9, column: 2 });
    expect(nearestStampedLocation(inner, () => null)).toBeNull();
  });
});
