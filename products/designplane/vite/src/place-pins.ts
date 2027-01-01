/**
 * What comments need of a plugin's page: which asset an element shows, and where the elements of earlier comments are.
 * It runs in the outer page and only reads. Browser code: it imports nothing but types and its limits.
 */
import type { PageInputMessage, PinsWanted } from "@designplane/core";
import type { TileFragment } from "@devroll/capture";
import { LIMITS } from "./page-input.js";

/** The metadata of the picture an element is, or of the only one in it. Null for one with none, or with several. */
export function assetOf(element: Element): string | null {
  const pictures = element.matches("img[data-picture]") ? [element] : [...element.querySelectorAll("img[data-picture]")];
  return pictures.length === 1 ? pictures[0]!.getAttribute("data-picture") : null;
}

/** Where each element is on the page. One that is not there, or not there once, is left out. */
export function measurePins(page: Document, selectors: readonly string[]): Extract<PageInputMessage, { type: "pins" }>["pins"] {
  return selectors.flatMap((selector) => {
    try {
      const found = page.querySelectorAll(selector);
      const box = found.length === 1 ? found[0]!.getBoundingClientRect() : null;
      return box && box.width > 0 && Math.abs(box.left) <= LIMITS.x && Math.abs(box.top) <= LIMITS.x ? [{ selector, x: box.left, y: box.top }] : [];
    } catch {
      return [];
    }
  });
}

/** The selectors in a message of the canvas; null for any other message, or one from elsewhere. */
function readWanted(event: MessageEvent, tile: TileFragment): readonly string[] | null {
  if (event.source !== window.parent || event.origin !== tile.parentOrigin) return null;
  const body = event.data as (Partial<PinsWanted> & { dp?: unknown; nonce?: unknown }) | null;
  if (!body || body.dp !== 1 || body.nonce !== tile.nonce || body.type !== "pins-wanted" || !Array.isArray(body.selectors)) return null;
  return body.selectors.filter((selector) => typeof selector === "string").slice(0, LIMITS.parts);
}

/** Answers the canvas, and again at each new width of the page. Returns the function that stops it. */
export function followPins(frame: HTMLIFrameElement, page: Document, tile: TileFragment, send: (message: PageInputMessage) => void): () => void {
  let wanted: readonly string[] = [];
  const answer = () => {
    // Only the page that was loaded first is ever read.
    if (wanted.length > 0 && frame.contentDocument === page) send({ type: "pins", pins: measurePins(page, wanted) });
  };
  const heard = (event: MessageEvent) => {
    const selectors = readWanted(event, tile);
    if (selectors === null) return;
    wanted = selectors;
    answer();
  };
  window.addEventListener("message", heard);
  const observer = new ResizeObserver(answer);
  observer.observe(frame);
  return () => {
    observer.disconnect();
    window.removeEventListener("message", heard);
  };
}
