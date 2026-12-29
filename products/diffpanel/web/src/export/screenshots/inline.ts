import { pairKey } from "../../evidence/screenshots/compare/pair";
import type { ImageProblem, LibraryDiff } from "../../evidence/screenshots/library";
import { exportScope, type ExportInput } from "../model";
import { dataUri, type Pixels } from "./encode";
import { EncodeThread } from "./encode-thread";
import { screenshotBlocks, type InlineScreenshots } from "./model";

/** An image as the library stores it: its pixels are not turned, and `orientation` is the turn its EXIF data asks for. */
export interface SourceImage extends Pixels {
  orientation?: number;
}

/** Where an export reads its screenshots. Each answer is null when the library cannot give it. */
export interface ScreenshotSource {
  /** The pixels are the caller's to keep. An image the library holds but cannot give is answered with the reason. */
  image(ref: string): Promise<SourceImage | ImageProblem | null>;
  /** The stored comparison and its PNG mask, absent when unavailable or above the size limit. */
  diff(before: string, after: string): Promise<{ diff: LibraryDiff; mask: Uint8Array } | null | undefined>;
  close(): void;
}

/**
 * Reads the screenshots an export shows and makes each ref and each pair's mask into one data URI, for
 * `renderExport`. The source is opened only when there is a screenshot to read.
 */
export async function inlineScreenshots(
  input: Pick<ExportInput, "request" | "reportId">, open: () => Promise<ScreenshotSource>, signal?: AbortSignal,
): Promise<InlineScreenshots> {
  const inlined = { images: {}, diffs: {}, stored: {}, problems: {} } satisfies InlineScreenshots as Required<InlineScreenshots>;
  const shots = screenshotBlocks(exportScope(input)).flatMap((block) => block.shots);
  if (shots.length === 0) return inlined;
  signal?.throwIfAborted();
  const source = await open();
  const encoder = new EncodeThread();
  try {
    // One at a time: a decoded screenshot can take 256 MB.
    for (const ref of new Set(shots.flatMap(({ before, after }) => [before, after]))) {
      if (ref === null) continue;
      signal?.throwIfAborted();
      const image = await source.image(ref);
      if (image === null) continue;
      if (typeof image === "string") {
        inlined.problems[ref] = image;
        continue;
      }
      const { orientation, ...pixels } = image;
      inlined.stored[ref] = { width: pixels.width, height: pixels.height, ...(orientation && { orientation }) };
      inlined.images[ref] = await encoder.webpUri(pixels);
    }
    const asked = new Set<string>();
    for (const { before, after } of shots) {
      if (before === null || after === null || !inlined.images[before] || !inlined.images[after]) continue;
      const key = pairKey(before, after);
      if (asked.has(key)) continue;
      signal?.throwIfAborted();
      asked.add(key);
      const compared = await source.diff(before, after);
      if (compared) inlined.diffs[key] = { diff: compared.diff, mask: dataUri("image/png", compared.mask) };
    }
  } finally {
    try {
      source.close();
    } finally {
      await encoder.close();
    }
  }
  return inlined;
}
