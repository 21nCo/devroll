import { AssetError, decodeImage } from "@diffpanel/storage";
import { isNotStored, LibraryImages } from "../assets/library-images.js";

/** Pixels and comparisons for the export renderer (`inlineScreenshots` in the web package). */
export interface ScreenshotSource {
  image(ref: string): Promise<{ width: number; height: number; data: Uint8Array } | null>;
  /** Undefined is a pair that exceeds the mask limit, null a read that may succeed later. */
  diff(before: string, after: string): Promise<{ diff: ReturnType<LibraryImages["summary"]>; mask: Uint8Array } | null | undefined>;
  close(): void;
}

/** The local library as an export reads it. An image that is gone or damaged is left out, and the export goes on. */
export async function librarySource(home: string): Promise<ScreenshotSource> {
  const library = await orNull(() => LibraryImages.open(home));
  return {
    image: async (ref) => library && orNull(async () => {
      const { record, bytes } = await library.image(ref);
      return decodeImage(record.type, bytes);
    }),
    diff: async (before, after) => {
      if (!library) return null;
      return orNull(async () => {
        try {
          const compared = await library.compare(before, after);
          return { diff: library.summary(compared), mask: compared.mask };
        } catch (error) {
          if (error instanceof AssetError && error.code === "diff-too-large") return undefined;
          throw error;
        }
      });
    },
    close: () => library?.close(),
  };
}

async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AssetError || isNotStored(error)) return null;
    throw error;
  }
}
