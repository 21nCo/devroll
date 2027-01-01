import { describe, expect, it } from "vitest";
import { ownerIsIn } from "./pick";

const page = (hovered: Element | null, activeElement: Element | null) => ({ activeElement, querySelector: () => hovered });
const tile = {} as HTMLIFrameElement;
const other = {} as HTMLIFrameElement;

describe("whose pick it is", () => {
  it("is the owner's in the tile under the pointer", () => {
    expect(ownerIsIn(tile, page(tile, null))).toBe(true);
    expect(ownerIsIn(tile, page(other, null))).toBe(false);
  });

  it("is not that of a tile that only took the keyboard while the pointer is in another", () => {
    expect(ownerIsIn(tile, page(other, tile))).toBe(false);
  });

  it("is the owner's in the tile that has the keyboard when the pointer is in none", () => {
    expect(ownerIsIn(tile, page(null, tile))).toBe(true);
    expect(ownerIsIn(tile, page(null, other))).toBe(false);
    expect(ownerIsIn(tile, page(null, null))).toBe(false);
  });
});
