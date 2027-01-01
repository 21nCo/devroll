import { describe, expect, it } from "vitest";
import { readTileFragment, tileUrl } from "./tile-url.js";

const tile = { origin: "http://localhost:5173", nonce: "n1", parentOrigin: "http://127.0.0.1:4100" };
const FRAGMENT = "#dp=n1&parent=http%3A%2F%2F127.0.0.1%3A4100";

describe("tileUrl", () => {
  it("names every slot in one iterbar parameter and marks the page as a tile", () => {
    expect(tileUrl({ ...tile, urlPath: "/__designplane/frame/landing/hero", variants: { hero: "bold", "cta.v2": "b_1" } }))
      .toBe(`http://localhost:5173/__designplane/frame/landing/hero?iterbar=hero:bold,cta.v2:b_1&designplane=1${FRAGMENT}`);
  });

  it("leaves the iterbar parameter out for a page without slots", () => {
    expect(tileUrl({ ...tile, urlPath: "/", variants: {} })).toBe(`http://localhost:5173/?designplane=1${FRAGMENT}`);
  });

  it("keeps the path's other parameters as written and replaces its own and the fragment", () => {
    expect(tileUrl({ ...tile, urlPath: "/pricing?plan=pro&iterbar=old:one&q=a%20b&designplane=0#top", variants: { hero: "bold" } }))
      .toBe(`http://localhost:5173/pricing?plan=pro&q=a%20b&iterbar=hero:bold&designplane=1${FRAGMENT}`);
  });

  it("encodes the nonce and the parent origin", () => {
    const url = tileUrl({ ...tile, urlPath: "/", variants: {}, nonce: "a&b=c", parentOrigin: "http://[::1]:4100" });
    expect(new URL(url).hash).toBe("#dp=a%26b%3Dc&parent=http%3A%2F%2F%5B%3A%3A1%5D%3A4100");
    expect(readTileFragment(new URL(url).hash)).toEqual({ nonce: "a&b=c", parentOrigin: "http://[::1]:4100" });
  });

  it("refuses a path that leaves the dev server", () => {
    for (const urlPath of ["//evil.example/x", "https://evil.example/x", "pricing", "/\\evil.example"]) {
      expect(() => tileUrl({ ...tile, urlPath, variants: {} }), urlPath).toThrow(TypeError);
    }
  });

  it("refuses a slot or variant name the registry would not read", () => {
    expect(() => tileUrl({ ...tile, urlPath: "/", variants: { "hero banner": "a" } })).toThrow(TypeError);
    expect(() => tileUrl({ ...tile, urlPath: "/", variants: { hero: "a,b:c" } })).toThrow(TypeError);
  });
});

describe("readTileFragment", () => {
  it("reads the nonce and the parent origin, with or without the leading #", () => {
    expect(readTileFragment(FRAGMENT)).toEqual({ nonce: "n1", parentOrigin: "http://127.0.0.1:4100" });
    expect(readTileFragment(FRAGMENT.slice(1))).toEqual({ nonce: "n1", parentOrigin: "http://127.0.0.1:4100" });
  });

  it("returns null without both fields or for a parent that is not an http(s) origin", () => {
    for (const hash of [
      "", "#section", "#dp=n1", "#parent=http%3A%2F%2F127.0.0.1%3A4100", "#dp=&parent=http%3A%2F%2F127.0.0.1%3A4100",
      "#dp=n1&parent=http%3A%2F%2F127.0.0.1%3A4100%2Fpath", "#dp=n1&parent=javascript%3Aalert(1)", "#dp=n1&parent=*", "#dp=n1&parent=null",
    ]) expect(readTileFragment(hash), hash).toBeNull();
  });
});
