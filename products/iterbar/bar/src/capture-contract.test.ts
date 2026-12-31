import { MAX_TEXT_EXCERPT_LENGTH as CAPTURE_EXCERPT_LENGTH, SLOT_ATTRIBUTE as CAPTURE_SLOT, SOURCE_ATTRIBUTE as CAPTURE_SOURCE } from "@devroll/capture";
import { MAX_TEXT_EXCERPT_LENGTH, SLOT_ATTRIBUTE, SOURCE_ATTRIBUTE } from "@iterbar/core";
import { describe, expect, it } from "vitest";

describe("@devroll/capture", () => {
  it("uses the attribute names and the excerpt length of the Iterbar contract", () => {
    expect(CAPTURE_SOURCE).toBe(SOURCE_ATTRIBUTE);
    expect(CAPTURE_SLOT).toBe(SLOT_ATTRIBUTE);
    expect(CAPTURE_EXCERPT_LENGTH).toBe(MAX_TEXT_EXCERPT_LENGTH);
  });
});
