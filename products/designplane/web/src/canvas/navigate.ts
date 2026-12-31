/** The canvas's end of a link between screens: a tile's page says which screen a clicked link leads to. */
import { screenLinkMessageSchema, type ScreenLinkMessage } from "@designplane/core";

/** The link a message from a tile's page reports; null for any other message, or one without the tile's nonce. */
export function readScreenLink(data: unknown, nonce: string): ScreenLinkMessage | null {
  const fields = data as { dp?: unknown; nonce?: unknown } | null;
  if (typeof fields !== "object" || fields === null || fields.dp !== 1 || fields.nonce !== nonce) return null;
  const parsed = screenLinkMessageSchema.safeParse(fields);
  return parsed.success ? parsed.data : null;
}

/**
 * Calls `onLink` for each link to another screen that is clicked in the tile's page. Only messages from the tile's
 * own window, sent from the dev server's origin with the tile's nonce, are read. Returns the function that stops.
 */
export function followScreenLinks(
  iframe: Pick<HTMLIFrameElement, "contentWindow">, devServerOrigin: string, nonce: string, onLink: (link: ScreenLinkMessage) => void,
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const listener = (event: MessageEvent): void => {
    if (event.origin !== devServerOrigin || event.source === null || event.source !== iframe.contentWindow) return;
    const link = readScreenLink(event.data, nonce);
    if (link) onLink(link);
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}
