import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDecisionItem, type ReviewRequest } from "diffpanel";
import { rendererFrom, type ExportRenderer } from "./export.js";

// Shared by the export tests. Synthetic review only: the repository is public.

/** The real export renderer, as the web package builds it. */
export const renderer = rendererFrom(join(dirname(createRequire(import.meta.url).resolve("@diffpanel/web/package.json")), "dist"));

/** Keeps the real image refs and comparison masks while giving each source image a 15 MB payload by default. */
export async function oversizedRenderer(options: {
  imageSize?: number;
  omitOversizedMask?: boolean;
  onImageRead?: () => void;
  onArchive?: () => void;
} = {}): Promise<ExportRenderer> {
  const real = await renderer();
  return {
    ...real,
    renderExport(input) {
      const result = real.renderExport(input);
      if (result.bundle) options.onArchive?.();
      return result;
    },
    inlineScreenshots: async (input, open) => {
      const read = await real.inlineScreenshots!(input, async () => {
        const source = await open();
        return options.omitOversizedMask ? { ...source, diff: () => Promise.resolve(undefined) } : source;
      }) as { images: Record<string, string> };
      const refs = Object.keys(read.images);
      if (refs.length) options.onImageRead?.();
      const images = Object.fromEntries(refs.map((ref) => [
        ref, `data:image/webp;base64,${randomBytes(options.imageSize ?? 15_000_000).toString("base64")}`,
      ]));
      return { ...read, images };
    },
  };
}

/** The Monday bundle example: five reports and three decisions. */
export async function mondayBundle(revision = 1): Promise<ReviewRequest> {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "reports", "monday-bundle.json");
  return { ...JSON.parse(await readFile(file, "utf8")), revision } as ReviewRequest;
}

export const reportId = "build-health";
export const otherReport = "flaky-tests";
export const decisionId = (request: ReviewRequest) => request.items.find(isDecisionItem)!.id;

/** A clock that returns each time given, then the last one again. */
export function clock(...times: string[]): () => Date {
  let next = 0;
  return () => new Date(times[Math.min(next++, times.length - 1)]!);
}
