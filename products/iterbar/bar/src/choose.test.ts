import { feedbackDraftSchema } from "@iterbar/core";
import { describe, expect, it } from "vitest";
import { chooseVariantDraft } from "./choose.js";

describe("chooseVariantDraft", () => {
  it("is a valid choose_variant draft naming the winner, with the page's other selections and a trimmed note", () => {
    const draft = chooseVariantDraft({ slot: "pricing", variant: "v2" }, "  Keep the cards  ", "http://localhost:5173/shop",
      [{ slot: "hero", variant: "b" }, { slot: "pricing", variant: "v2" }]);
    expect(feedbackDraftSchema.parse(draft)).toEqual({
      schemaVersion: 2,
      kind: "choose_variant",
      text: "Keep the cards",
      pageUrl: "http://localhost:5173/shop",
      target: null,
      activeVariants: [{ slot: "hero", variant: "b" }, { slot: "pricing", variant: "v2" }],
      choice: { slot: "pricing", variant: "v2" },
      screenshotUnavailableReason: null,
      evidenceWindow: null,
    });
  });

  it("records the winner as the slot's active variant even when the page's selections lag behind", () => {
    const draft = chooseVariantDraft({ slot: "pricing", variant: "v3" }, "", "http://localhost:5173/", [{ slot: "pricing", variant: "v1" }]);
    expect(draft.activeVariants).toEqual([{ slot: "pricing", variant: "v3" }]);
    expect(draft.text).toBe("");
    expect(feedbackDraftSchema.safeParse(draft).success).toBe(true);
  });
});
