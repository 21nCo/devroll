import { AssetError, decodeImage, readImageMetadata } from "@diffpanel/storage";
import { isNotStored, LibraryImages } from "../assets/library-images.js";
import { colourProfile, exifOrientation } from "./image-metadata.js";

/** An image as its file stores it, with what the export renderer needs to show it as the app does. */
export interface SourceImage {
  width: number;
  height: number;
  data: Uint8Array;
  /** The ICC profile the pixels are in. */
  profile?: Uint8Array;
  /** The turn its EXIF data asks for, from 2 to 8. The pixels are not turned, because a comparison counts them as stored. */
  orientation?: number;
}

/** Why the library cannot give an image it holds: its data is damaged, or its file may not be read. */
export type ImageProblem = "unconverted" | "unreadable";

/** Pixels and comparisons for the export renderer (`inlineScreenshots` in the web package). */
export interface ScreenshotSource {
  /** Null is an image the library does not hold. */
  image(ref: string): Promise<SourceImage | ImageProblem | null>;
  /** Undefined is a pair that exceeds the mask limit, null a read that may succeed later. */
  diff(before: string, after: string): Promise<{ diff: ReturnType<LibraryImages["summary"]>; mask: Uint8Array } | null | undefined>;
  close(): void;
}

/** The local library as an export reads it. An image that is gone, damaged or not readable is left out, and the export goes on. */
export async function librarySource(home: string): Promise<ScreenshotSource> {
  const library = await orNull(() => LibraryImages.open(home));
  return {
    image: async (ref) => {
      if (!library) return null;
      try {
        const { record: { type }, bytes } = await library.image(ref);
        const metadata = readImageMetadata(type, bytes);
        return { ...decodeImage(type, bytes), profile: colourProfile(metadata), orientation: exifOrientation(type, metadata) };
      } catch (error) {
        if (isNotReadable(error)) return "unreadable";
        if (error instanceof AssetError && error.code === "corrupt-image") return "unconverted";
        if (error instanceof AssetError || isNotStored(error)) return null;
        throw error;
      }
    },
    diff: async (before, after) => {
      if (!library) return null;
      return orNull(async () => {
        try {
          const compared = await library.compare(before, after);
          return { diff: library.summary(compared), mask: compared.mask };
        } catch (error) {
          if (error instanceof AssetError && error.code === "diff-too-large") return undefined;
          if (isNotReadable(error)) return null;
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

/** Whether an error says a file is there but may not be opened. */
function isNotReadable(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM";
}
