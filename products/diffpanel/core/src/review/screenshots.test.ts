import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { reviewRequestJsonSchema, validateGeneratedReview, validateReviewRequest, type ReviewRequest } from "../index.js";

// Refs are built at run time so no committed literal looks like a secret.
const ref = (digit: string): string => `sha256:${digit.repeat(64)}`;

type Shot = Record<string, unknown>;

function shot(id: string, extra: Shot = {}): Shot {
  return {
    id, label: `Shot ${id}`, viewport: { width: 1280, height: 800 }, theme: "light",
    before: ref("a"), after: ref("b"), ...extra,
  };
}

function block(shots: Shot[] = [shot("desktop")], extra: Shot = {}): Shot {
  return { type: "screenshots", id: "ui", title: "The panel before and after", for: { items: ["item-1"] }, shots, ...extra };
}

function request(evidence: unknown[]): unknown {
  const base: ReviewRequest = {
    schema: "diffpanel.review/1",
    reviewId: "example-review",
    revision: 1,
    title: "Panel changes",
    ask: "Pick one.",
    requestedBy: { agent: "Example agent" },
    createdAt: "2026-01-01T00:00:00Z",
    groups: [{ id: "changes", title: "Changes" }],
    items: [{
      id: "first-item", group: "changes", title: "Change the panel", summary: "The panel changes.",
      actions: [
        { id: "accept", kind: "accept", label: "Accept", outcome: "Ship it." },
        { id: "reject", kind: "reject", label: "Reject", outcome: "Keep it." },
      ],
      recommended: "accept", recommendationReason: "It reads better.", comment: { requiredFor: [] }, basis: [],
    }],
  };
  const [item] = base.items;
  return { ...base, items: [{ ...item, evidence }] };
}

describe("screenshots on a decision item", () => {
  it("accepts a valid block", () => {
    const result = validateReviewRequest(request([block([
      shot("desktop", { state: "open" }),
      shot("new-screen", { before: null, theme: "dark" }),
      shot("removed-screen", { after: null }),
    ], { caption: "Both themes.", mode: "slider", threshold: 0.05 })]));
    expect(result).toMatchObject({ valid: true, errors: [] });
  });

  it("rejects a malformed ref with its path", () => {
    for (const bad of [`sha256:${"a".repeat(63)}`, `sha256:${"A".repeat(64)}`, `sha1:${"a".repeat(64)}`, "https://example.test/a.png"]) {
      const result = validateReviewRequest(request([block([shot("desktop", { before: bad })])]));
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.stringMatching(/^\$\.items\[0\]\.evidence\[0\]\.shots\[0\]\.before: /)]);
    }
  });

  it("rejects a duplicate shot id", () => {
    const result = validateReviewRequest(request([block([shot("one"), shot("two"), shot("one")])]));
    expect(result.errors).toEqual(["$.items[0].evidence[0].shots[2].id: Duplicate shot id in this block"]);
  });

  it("rejects a shot with neither side", () => {
    const result = validateReviewRequest(request([block([shot("one", { before: null, after: null })])]));
    expect(result.errors).toEqual(["$.items[0].evidence[0].shots[0]: A shot needs a before or an after image"]);
  });

  it("rejects a missing side as well as a null one", () => {
    const noAfter = shot("one");
    delete noAfter.after;
    expect(validateReviewRequest(request([block([noAfter])])).valid).toBe(false);
  });

  it("accepts 12 shots and rejects 13", () => {
    const shots = (count: number): Shot[] => Array.from({ length: count }, (_, index) => shot(`shot-${index}`, { after: null }));
    expect(validateReviewRequest(request([block(shots(12))])).valid).toBe(true);
    const result = validateReviewRequest(request([block(shots(13))]));
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.stringMatching(/^\$\.items\[0\]\.evidence\[0\]\.shots: /)]);
  });

  it("rejects a block without shots or without hunks", () => {
    expect(validateReviewRequest(request([block([])])).valid).toBe(false);
    expect(validateReviewRequest(request([block([shot("one")], { for: { items: [] } })])).errors)
      .toEqual([expect.stringMatching(/^\$\.items\[0\]\.evidence\[0\]\.for\.items: /)]);
    expect(validateReviewRequest(request([block([shot("one")], { for: { items: ["item-1", "item-1"] } })])).errors)
      .toEqual(["$.items[0].evidence[0].for.items[1]: Duplicate item id"]);
  });

  it("rejects unknown fields, modes, themes, viewports and thresholds", () => {
    const bad: Shot[] = [
      block([shot("one")], { mode: "fade" }),
      block([shot("one")], { threshold: -1 }),
      block([shot("one")], { threshold: 101 }),
      block([shot("one")], { note: "extra" }),
      block([shot("one", { theme: "sepia" })]),
      block([shot("one", { viewport: { width: 0, height: 800 } })]),
      block([shot("one", { viewport: { width: 1280.5, height: 800 } })]),
      block([shot("one", { url: "https://example.test/a.png" })]),
    ];
    for (const entry of bad) expect(validateReviewRequest(request([entry])).valid).toBe(false);
  });

  it("accepts 40 refs under the 2 MB limit and rejects the 41st", () => {
    // Twenty shots with a before and an after image each.
    const shots = Array.from({ length: 20 }, (_, index) => shot(`shot-${index}`, { before: ref("c"), after: ref("d") }));
    const forty = request([block(shots.slice(0, 12)), block(shots.slice(12), { id: "more" })]);
    expect(JSON.stringify(forty).length).toBeLessThan(2_000_000);
    expect(validateReviewRequest(forty)).toMatchObject({ valid: true });

    const extra = request([block(shots.slice(0, 12)), block([...shots.slice(12), shot("one-more", { after: null })], { id: "more" })]);
    expect(validateReviewRequest(extra).errors).toEqual([
      "$.items[0].evidence[1].shots[8].before: At most 40 screenshot refs are allowed in one request or review",
    ]);
  });

  it("is part of the exported JSON schema with the ref pattern and limits", () => {
    const text = JSON.stringify(reviewRequestJsonSchema());
    expect(text).toContain('"const":"screenshots"');
    expect(text).toContain("^sha256:[0-9a-f]{64}$");
    expect(text).toContain('"maxItems":12');
  });

  it("states in the exported JSON Schema that a shot needs an image", () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const check = ajv.compile(reviewRequestJsonSchema());
    expect(check(request([block([shot("one")])]))).toBe(true);
    expect(check(request([block([shot("one", { before: null, after: null })])]))).toBe(false);
    expect(check(request([block([shot("one", { before: null })])]))).toBe(true);
    expect(check(request([block([shot("one")], { for: { items: ["item-1", "item-1"] } })]))).toBe(false);
  });
});

// A review of two hunks; a chapter may cite only its own.
const hunk = (id: string, ordinal: number) => ({
  id, ordinal, kind: "hunk" as const, filePath: "src/a.ts", oldPath: null, status: "modified" as const,
  ...Object.fromEntries(["oldStart", "oldLines", "newStart", "newLines"].map((key) => [key, 1])) as Record<string, number>,
  patch: "patch", contentHash: `hash-${id}`,
});
const manifest = {
  schemaVersion: 1 as const, runId: "run-1", repositoryId: "repo-1", repositoryRoot: "/tmp/repo", repositoryName: "repo",
  createdAt: "2026-08-08T00:00:00.000Z", snapshotHash: "snapshot", skipped: [],
  scope: { type: "worktree" as const, baseRef: "HEAD", baseSha: "abc" },
  files: [{
    id: "file-1", filePath: "src/a.ts", oldPath: null, status: "modified" as const, language: "typescript",
    beforeBlob: "before", afterBlob: "after", additions: 1, deletions: 1, size: 20,
    items: [hunk("item-1", 0), hunk("item-2", 1)],
  }],
};

function review(chapterExtra: Shot = {}): unknown {
  return {
    schemaVersion: 1, runId: "run-1",
    chapters: [
      { id: "chapter-1", order: 1, title: "The panel", summary: "The panel changes.", itemRefs: ["item-1"], keyChanges: [], ...chapterExtra },
      { id: "chapter-2", order: 2, title: "The helper", summary: "The helper changes.", itemRefs: ["item-2"], keyChanges: [] },
    ],
    prologue: {
      motivation: null, outcome: null, diagram: null,
      keyChanges: [{ summary: "Panel", description: "The panel changes." }],
      focusAreas: [{ type: "architecture", severity: "info", title: "Panel", description: "Check the panel.", locations: ["src/a.ts"] }],
      complexity: { level: "low", reasoning: "Two hunks." },
    },
  };
}

describe("screenshots on a chapter", () => {
  it("accepts a valid block that cites the chapter's hunk", () => {
    expect(validateGeneratedReview(manifest, review({ visuals: [block()] }))).toMatchObject({ valid: true, errors: [] });
  });

  it("accepts a chapter without screenshots, with or without a reason", () => {
    expect(validateGeneratedReview(manifest, review()).valid).toBe(true);
    expect(validateGeneratedReview(manifest, review({ visualsOmissionReason: "Only internal helpers changed." })).valid).toBe(true);
  });

  it("rejects a hunk id that is not one of the chapter's items", () => {
    const unknown = validateGeneratedReview(manifest, review({ visuals: [block([shot("one")], { for: { items: ["missing"] } })] }));
    const sibling = validateGeneratedReview(manifest, review({ visuals: [block([shot("one")], { for: { items: ["item-2"] } })] }));
    expect(unknown.errors).toEqual(["chapter chapter-1 visuals[0] references item missing that is not one of the chapter's items"]);
    expect(sibling.errors).toEqual(["chapter chapter-1 visuals[0] references item item-2 that is not one of the chapter's items"]);
  });

  it("rejects an empty visuals list together with an omission reason", () => {
    expect(validateGeneratedReview(manifest, review({ visuals: [], visualsOmissionReason: "None." })).errors)
      .toEqual(["chapter chapter-1 visuals and visualsOmissionReason are mutually exclusive"]);
  });

  it("rejects screenshots together with an omission reason or a blank reason", () => {
    expect(validateGeneratedReview(manifest, review({ visuals: [block()], visualsOmissionReason: "None." })).errors)
      .toEqual(["chapter chapter-1 visuals and visualsOmissionReason are mutually exclusive"]);
    expect(validateGeneratedReview(manifest, review({ visualsOmissionReason: "  " })).valid).toBe(false);
  });

  it("rejects a malformed ref, a duplicate shot id, a shot with neither side and 13 shots", () => {
    const failing = (shots: Shot[]): string[] => validateGeneratedReview(manifest, review({ visuals: [block(shots)] })).errors;
    expect(failing([shot("one", { after: "nope" })])).toEqual([expect.stringMatching(/^review\.chapters\.0\.visuals\.0\.shots\.0\.after: /)]);
    expect(failing([shot("one"), shot("one")])).toEqual(["review.chapters.0.visuals.0.shots.1.id: Duplicate shot id in this block"]);
    expect(failing([shot("one", { before: null, after: null })]))
      .toEqual(["review.chapters.0.visuals.0.shots.0: A shot needs a before or an after image"]);
    expect(failing(Array.from({ length: 13 }, (_, index) => shot(`shot-${index}`)))).toEqual([expect.stringMatching(/^review\.chapters\.0\.visuals\.0\.shots: /)]);
  });

  it("rejects more than 40 refs across a review's chapters", () => {
    const shots = Array.from({ length: 20 }, (_, index) => shot(`shot-${index}`));
    const many = review({ visuals: [block(shots.slice(0, 12), { id: "a" }), block(shots.slice(12), { id: "b" }), block([shot("x")], { id: "c" })] });
    expect(validateGeneratedReview(manifest, many).errors).toEqual(["review.chapters.0.visuals.2.shots.0.before: At most 40 screenshot refs are allowed in one request or review"]);
  });
});
