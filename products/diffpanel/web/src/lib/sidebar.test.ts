import { expect, it, vi } from "vitest";
import type { ReviewSummary } from "./api";
import { matchesFilter } from "./sidebar";

it.each([undefined, "tr"])("filters dotted I consistently with locale %s", (locale) => {
  const lower = String.prototype.toLocaleLowerCase;
  const localized = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
    return lower.call(this, locale);
  });
  const review: ReviewSummary = {
    reviewId: "sample-review",
    revision: 1,
    title: "Introduce the İstanbul office",
    state: "open",
    createdAt: "2026-12-17T00:00:00Z",
    submittedAt: null,
    url: "/r/sample-review",
    apiUrl: "/api/reviews/sample-review",
  };
  try {
    expect(matchesFilter(review, "intro")).toBe(true);
    expect(matchesFilter(review, "istanbul")).toBe(true);
    expect(matchesFilter({ ...review, title: "I\u0307stanbul" }, "İSTANBUL")).toBe(true);
    expect(matchesFilter(review, " SAMPLE-REVIEW ")).toBe(true);
    expect(matchesFilter(review, "ankara")).toBe(false);
  } finally {
    localized.mockRestore();
  }
});
