import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ItemMatch } from "@diffpanel/presentation";
import { ReviewEvidence } from "./review-evidence.js";
import type { ScreenshotsBlock } from "./screenshots.js";

afterEach(() => vi.restoreAllMocks());

const name = (index: number) => `file-${String(index).padStart(4, "0")}`;

function chapter(size: number): ItemMatch[] {
  return Array.from({ length: size }, (_, index) => {
    const id = name(index);
    const item = {
      id, kind: "hunk" as const, filePath: `${id}.ts`, oldPath: null, status: "modified" as const, ordinal: 0,
      oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch: `@@ -1 +1 @@\n-const a = ${index};\n+const b = ${index};`, contentHash: id,
    };
    return { item, file: { id, filePath: `${id}.ts`, oldPath: null, status: "modified" as const, beforeBlob: "x", afterBlob: "y", additions: 1, deletions: 1, language: "typescript", size: 1, items: [item] } };
  });
}

const block = (index: number): ScreenshotsBlock => ({
  type: "screenshots", id: `block-${index}`, title: `Fake page ${index}`, for: { items: [name(index)] },
  shots: [{ id: "wide", label: "Desktop", viewport: { width: 1440, height: 900 }, before: null, after: `sha256:${"a".repeat(64)}` }],
});

/** The page of a chapter, and how many list entries its membership checks could have to look at. */
function render(size: number): { markup: string; scanned: number } {
  const matches = chapter(size);
  const includes = Array.prototype.includes;
  let scanned = 0;
  const spy = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: unknown[], ...args) {
    scanned += this.length;
    return includes.apply(this, args);
  });
  const markup = renderToStaticMarkup(<ReviewEvidence matches={matches} chapters={[]} visuals={[block(3), block(20)]} onOpen={() => {}} onChapter={() => {}} />);
  spy.mockRestore();
  return { markup, scanned };
}

it("lists a large chapter in its own order with each screenshot under its change, and work that grows with its size", () => {
  const { markup, scanned } = render(1_000);
  const shown = [...markup.matchAll(/Open saved diff for (file-\d+)\.ts|aria-label="Screenshots: (Fake page \d+)"/g)].map(([, file, page]) => file ?? page);
  const expected = Array.from({ length: 30 }, (_, index) => name(index));
  expected.splice(21, 0, "Fake page 20");
  expected.splice(4, 0, "Fake page 3");
  expect(shown).toEqual(expected);
  expect(markup).toContain("970 remaining");
  // Twice the chapter is at most about twice the work. A scan of the list for each change would be four times.
  expect(render(2_000).scanned).toBeLessThan(scanned * 2.5);
});
