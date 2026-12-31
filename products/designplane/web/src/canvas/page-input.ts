/** The canvas's end of what a tile's page leaves to it: presses, scrolling, Space and links (see `readPageInput`). */
import { readPageInput, type PageInputMessage } from "@designplane/core";

/**
 * Calls `onInput` for each input the page the canvas opened in `iframe` passes on. The message must come from that
 * iframe's own window, from the dev server's origin, with the nonce the canvas gave that page; anything else does
 * nothing. Returns the function that stops: a page that was closed is no longer heard.
 */
export function followPageInput(
  iframe: Pick<HTMLIFrameElement, "contentWindow">, devServerOrigin: string, nonce: string, onInput: (input: PageInputMessage) => void,
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const listener = (event: MessageEvent): void => {
    if (event.origin !== devServerOrigin || event.source === null || event.source !== iframe.contentWindow) return;
    const input = readPageInput(event.data, nonce);
    if (input) onInput(input);
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}
