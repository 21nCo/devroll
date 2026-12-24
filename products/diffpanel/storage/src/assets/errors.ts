export type AssetErrorCode =
  | "unsupported-type"
  | "svg"
  | "animated"
  | "too-large"
  | "dimensions"
  | "corrupt-image"
  | "invalid-ref"
  | "not-found"
  | "diff-too-large"
  | "outside-library";

/** The limit an asset ran into, named so a caller can say which one. */
export interface AssetLimit {
  name: "maxBytes" | "maxSide" | "maxDiffPixels";
  max: number;
  actual: number;
}

export class AssetError extends Error {
  constructor(readonly code: AssetErrorCode, message: string, readonly limit?: AssetLimit) {
    super(message);
    this.name = "AssetError";
  }
}
