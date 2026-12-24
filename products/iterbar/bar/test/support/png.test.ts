import { describe, expect, it } from "vitest";
import { countsAlike } from "./png.js";

describe("countsAlike", () => {
  it.each([
    { want: 1520, allowed: 30 },
    { want: 100, allowed: 3 },
  ])("allows $allowed pixels more or fewer than $want, and no further", ({ want, allowed }) => {
    for (const sign of [1, -1]) {
      expect(countsAlike(want + sign * allowed, want)).toBe(true);
      expect(countsAlike(want + sign * (allowed + 1), want)).toBe(false);
    }
  });
});
