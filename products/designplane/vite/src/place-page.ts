/**
 * The script of the page around a plugin's page. It loads the plugin's page into its frame, watches that no other page
 * takes its place, and then answers the canvas as an ordinary frame does, and says where the page's pictures and the elements of its comments lie. It runs in the outer page only.
 */
import { FRAME_MOUNT_ID, NOTE_MARK } from "./mount-id.js";
import { followMarks } from "./place-marks.js";
import { assetOf, followPins } from "./place-pins.js";
import { startDesignplaneClient } from "./runtime.js";

export const LEFT_MESSAGE = "This plugin page tried to open another page. Designplane stopped showing it.";
const WATCH_MS = 250;

function documentOf(frame: HTMLIFrameElement): Document | null {
  try {
    return frame.contentDocument;
  } catch {
    return null;
  }
}

/**
 * Loads the page and resolves with its document, or null when another one came. Only the document that was loaded
 * first is ever read: once the frame holds any other, the frame is removed, before anything of that page is looked at.
 */
export function watchPluginPage(frame: HTMLIFrameElement, stopped: () => void): Promise<Document | null> {
  const wanted = new URL(frame.dataset.page ?? "", location.href).href;
  return new Promise((done) => {
    let first: Document | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = (): void => {
      clearInterval(timer);
      document.removeEventListener("securitypolicyviolation", refused);
      frame.remove();
      stopped();
      done(null);
    };
    // A link to another address: this page's rule refuses it. Some browsers then leave the plugin's page standing and
    // report no load, so the refusal itself counts. The frame is the only thing here that rule can be about.
    const refused = (event: SecurityPolicyViolationEvent): void => {
      if (event.effectiveDirective === "frame-src") stop();
    };
    document.addEventListener("securitypolicyviolation", refused);
    frame.addEventListener("load", () => {
      const now = documentOf(frame);
      if (first !== null) return now === first ? undefined : stop();
      // The empty document a frame starts with is not the page yet.
      if (now?.URL === "about:blank") return;
      if (now?.URL !== wanted) return stop();
      first = now;
      // A page that is replaced by one the browser refuses to load may report no load.
      timer = setInterval(() => { if (documentOf(frame) !== first) stop(); }, WATCH_MS);
      done(first);
    });
    frame.src = wanted;
  });
}

/** Starts the page: the plugin's page first, then the runtime, so the canvas hears that a place is ready when it is. */
export async function startPlacePage(options: { readonly configUrl: string }): Promise<void> {
  const mount = document.getElementById(FRAME_MOUNT_ID);
  const frame = mount?.querySelector("iframe");
  const note = document.querySelector<HTMLElement>(`[${NOTE_MARK}]`);
  if (note && window.parent === window) note.hidden = false;
  let page: Document | null = null;
  let stops: (() => void)[] = [];
  if (mount && frame) {
    page = await watchPluginPage(frame, () => {
      page = null;
      for (const stop of stops) stop();
      const message = document.createElement("p");
      message.className = "problem";
      message.textContent = LEFT_MESSAGE;
      mount.removeAttribute("role");
      mount.removeAttribute("aria-label");
      mount.replaceChildren(message);
      note?.remove();
    });
  }
  await startDesignplaneClient({
    ...options,
    // Once the plugin's page was left there is nothing to pick, and the message that says so is no part of a place.
    inner: { pickFrame: () => (frame && page !== null && frame.contentDocument === page ? frame : null), aboutOf: assetOf },
    connected: (send, tile) => { if (frame && page) stops = [followMarks(frame, page, send), followPins(frame, page, tile, send)]; },
  });
}
