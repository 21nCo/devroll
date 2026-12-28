import { pairKey } from "../../evidence/screenshots/compare/pair";
import type { LibraryDiff } from "../../evidence/screenshots/library";
import { exportScope, type ExportInput } from "../model";
import { dataUri, webpUri, type Pixels } from "./encode";
import { screenshotBlocks, type InlineScreenshots } from "./model";

/** Where an export reads its screenshots. Each answer is null when the library cannot give it. */
export interface ScreenshotSource {
  image(ref: string): Promise<Pixels | null>;
  /** The stored comparison and its PNG mask, absent when unavailable or above the size limit. */
  diff(before: string, after: string): Promise<{ diff: LibraryDiff; mask: Uint8Array } | null | undefined>;
  close(): void;
}

/**
 * Reads the screenshots an export shows and makes each ref and each pair's mask into one data URI, for
 * `renderExport`. The source is opened only when there is a screenshot to read.
 */
export async function inlineScreenshots(
  input: Pick<ExportInput, "request" | "reportId">, open: () => Promise<ScreenshotSource>,
): Promise<InlineScreenshots> {
  const inlined: InlineScreenshots = { images: {}, diffs: {} };
  const shots = screenshotBlocks(exportScope(input)).flatMap((block) => block.shots);
  if (shots.length === 0) return inlined;
  const source = await open();
  try {
    // One at a time: a decoded screenshot can take 256 MB.
    for (const ref of new Set(shots.flatMap(({ before, after }) => [before, after]))) {
      const pixels = ref === null ? null : await source.image(ref);
      if (ref !== null && pixels) inlined.images[ref] = await webpUri(pixels);
    }
    for (const { before, after } of shots) {
      if (before === null || after === null || !inlined.images[before] || !inlined.images[after]) continue;
      const key = pairKey(before, after);
      const compared = inlined.diffs[key] ? null : await source.diff(before, after);
      if (compared) inlined.diffs[key] = { diff: compared.diff, mask: dataUri("image/png", compared.mask) };
    }
  } finally {
    source.close();
  }
  return inlined;
}
