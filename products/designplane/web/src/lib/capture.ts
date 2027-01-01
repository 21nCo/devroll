/** The one place the app touches @devroll/capture, so everything else can be tested without a real iframe. */
import type { CaptureChildMessage } from "@designplane/core";
import { createCaptureParent, TILE_PARAMETER, tileUrl } from "@devroll/capture";
import type { TileSpec } from "../canvas/layout";
import type { TileBridge } from "../state/tiles.svelte";

/**
 * What a page in a tile may do. It keeps its own origin, which is never the canvas's, and everything an app needs,
 * but it cannot replace the canvas: a link to the top window or a script that leaves its frame has no effect.
 */
export const TILE_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox allow-pointer-lock";

export interface TileConnection extends TileBridge {
  dispose(): void;
}

export interface TileAddress {
  /** What the iframe loads: the page with its variants, and the nonce and canvas origin in the fragment. */
  src: string;
  /** The same page without the fragment, for opening in a tab of its own. */
  href: string;
  nonce: string;
}

/** Null when the path or a variant name cannot be put in a tile URL. */
export function tileAddress(spec: Pick<TileSpec, "urlPath" | "variants">, devServerOrigin: string, parentOrigin: string = location.origin): TileAddress | null {
  const nonce = crypto.randomUUID();
  try {
    // The page answers only the origin named here, so it is always the canvas's own.
    const src = tileUrl({ origin: devServerOrigin, urlPath: spec.urlPath, variants: spec.variants, nonce, parentOrigin });
    const page = new URL(src);
    page.hash = "";
    page.searchParams.delete(TILE_PARAMETER);
    return { src, href: page.href, nonce };
  } catch {
    return null;
  }
}

export function connectTile(iframe: HTMLIFrameElement, devServerOrigin: string, nonce: string, onMessage: (message: CaptureChildMessage) => void): TileConnection {
  return createCaptureParent({ iframe, origin: devServerOrigin, nonce, onMessage });
}
