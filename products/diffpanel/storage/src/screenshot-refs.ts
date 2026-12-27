import type { GeneratedReview } from "diffpanel";

// Without Node, so the VS Code webview reads a review's refs with the same code that publishing checks them with.

export type ScreenshotsBlock = NonNullable<GeneratedReview["chapters"][number]["visuals"]>[number];

export interface ScreenshotRefLocation {
  readonly path: string;
  readonly ref: string;
}

export function collectBlockRefs(blocks: readonly { block: ScreenshotsBlock; prefix: string }[]): ScreenshotRefLocation[] {
  const locations: ScreenshotRefLocation[] = [];
  for (const { block, prefix } of blocks) {
    block.shots.forEach((shot, shotIndex) => {
      for (const side of ["before", "after"] as const) {
        const ref = shot[side];
        if (ref !== null) locations.push({ path: `${prefix}.shots[${shotIndex}].${side}`, ref });
      }
    });
  }
  return locations;
}

/** Every screenshot image ref in a generated chapter review, with its JSON path. */
export function screenshotRefsInGeneratedReview(review: GeneratedReview): ScreenshotRefLocation[] {
  return collectBlockRefs(
    review.chapters.flatMap((chapter, chapterIndex) =>
      (chapter.visuals ?? []).map((block, visualIndex) => ({
        block,
        prefix: `$.chapters[${chapterIndex}].visuals[${visualIndex}]`,
      }))),
  );
}
