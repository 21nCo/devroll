import { envelope, parseChildMessage, type CaptureChildMessage, type CaptureParentMessage } from "./messages.js";

/** How long {@link CaptureParent.capture} waits for the frame's answer by default. */
export const CAPTURE_TIMEOUT_MS = 15_000;

export interface CaptureParentOptions {
  /** The tile's iframe, loaded from a {@link tileUrl}. */
  readonly iframe: HTMLIFrameElement;
  /** The origin of the page in the iframe. Messages go only there, and only messages from it are read. */
  readonly origin: string;
  /** The nonce in the tile's URL. */
  readonly nonce: string;
  /** Every message the framed page sends, answers to `capture` included. */
  onMessage(message: CaptureChildMessage): void;
}

export type CaptureOutcome = { png: Blob } | { reason: string };

export interface CaptureParent {
  send(message: CaptureParentMessage): void;
  /** A PNG of the element `selector` names in the frame, or of the picked element for `null`. Never rejects. */
  capture(selector: string | null, timeoutMs?: number): Promise<CaptureOutcome>;
  /** Stops listening; captures still waiting resolve with a reason. */
  dispose(): void;
}

function pngBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: "image/png" });
}

/**
 * The framing page's end of the bridge to one tile. It greets the frame now and each time the iframe loads, so the
 * frame answers `ready` whichever side started first.
 */
export function createCaptureParent(options: CaptureParentOptions): CaptureParent {
  const { iframe, origin, nonce } = options;
  const view = iframe.ownerDocument.defaultView ?? window;
  const waiting = new Map<string, (outcome: CaptureOutcome) => void>();
  let requests = 0;
  let disposed = false;

  /**
   * False while the iframe still shows its first, empty document, which has this page's origin: a message for the
   * tile's origin would not be delivered there and the browser would log each one.
   */
  const pageLoaded = (target: Window): boolean => {
    try {
      return target.origin !== view.origin || origin === view.origin;
    } catch {
      // Reading the location of another origin's window throws: the tile's page is there.
      return true;
    }
  };
  const send = (message: CaptureParentMessage): void => {
    const target = iframe.contentWindow;
    if (!disposed && target && pageLoaded(target)) target.postMessage(envelope(nonce, message), origin);
  };
  const greet = (): void => send({ type: "hello" });

  const onWindowMessage = (event: MessageEvent): void => {
    if (event.origin !== origin || event.source !== iframe.contentWindow) return;
    const message = parseChildMessage(event.data, nonce);
    if (!message) return;
    if (message.type === "captured") {
      const settle = waiting.get(message.requestId);
      waiting.delete(message.requestId);
      if (message.pngBase64 === null) settle?.({ reason: message.reason ?? "The frame gave no reason" });
      else {
        try {
          settle?.({ png: pngBlob(message.pngBase64) });
        } catch {
          settle?.({ reason: "The frame sent an image that could not be read" });
        }
      }
    }
    options.onMessage(message);
  };

  view.addEventListener("message", onWindowMessage);
  iframe.addEventListener("load", greet);
  greet();

  return {
    send,
    capture(selector, timeoutMs = CAPTURE_TIMEOUT_MS) {
      if (disposed) return Promise.resolve({ reason: "The frame is closed" });
      requests += 1;
      const requestId = `capture-${requests}`;
      return new Promise<CaptureOutcome>((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(requestId);
          resolve({ reason: `The frame did not answer within ${Math.round(timeoutMs / 1000)} seconds` });
        }, timeoutMs);
        waiting.set(requestId, (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        });
        send({ type: "capture", requestId, selector });
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      view.removeEventListener("message", onWindowMessage);
      iframe.removeEventListener("load", greet);
      for (const settle of waiting.values()) settle({ reason: "The frame is closed" });
      waiting.clear();
    },
  };
}
