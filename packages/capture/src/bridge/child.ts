import { installCrosshair } from "../crosshair.js";
import { PICKER_CSS } from "../picker-css.js";
import { ElementPicker, type PickerOptions } from "../picker.js";
import { captureScreenshot, RenderSlot, type ScreenshotResult } from "../screenshot.js";
import { describeTarget, type SourceLocation } from "../target.js";
import { envelope, parseParentMessage, type CaptureChildMessage, type CaptureParentMessage, type SlotState } from "./messages.js";
import { readTileFragment } from "./tile-url.js";

/** Largest PNG the child sends over the bridge. */
export const MAX_BRIDGE_PNG_BYTES = 10 * 1024 * 1024;
/** How long a run of size changes settles before `resized` is sent. */
const RESIZE_SETTLE_MS = 100;
/** What a page that is as tall as its frame gets at least, so one measured while it was still empty is not cut to nothing. */
const WINDOW_HEIGHT = 640;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The part of {@link ElementPicker} the child drives. */
export interface CapturePicker {
  start(): void;
  stop(): void;
  clearPick(): void;
}

/** What the child reads from its window. Tests replace it. */
export interface CaptureChildPage {
  /** The page's URL fragment, with or without the leading `#`. */
  readonly hash: string;
  /** The window that frames this page, or `null` at the top level. */
  readonly parent: Window | null;
}

export interface CaptureChildOptions {
  /** The page's variants slots as they are now. */
  getSlots(): SlotState[];
  /** Calls `listener` after every change to the slots; returns the unsubscribe function. */
  subscribeSlots(listener: () => void): () => void;
  /** Where an element is written, or `null` when the page does not say. */
  readSourceLocation(element: Element): SourceLocation | null;
  /**
   * The origins a framing page may have. Without it, only a page on this machine (`localhost`, `127.0.0.1`, `[::1]`)
   * may frame this one: the fragment names the parent, and any site could write that fragment.
   */
  readonly allowedParentOrigins?: readonly string[];
  /**
   * The element that holds everything the page shows, for a page that is one component mounted alone. Its bottom edge
   * is then the page's height, whatever `min-height: 100vh` or `height: 100%` the project's styles give `html` and
   * `body`: those make the document as tall as the iframe, so a tile sized from the document could never shrink.
   */
  readonly contentRoot?: () => Element | null;
  /**
   * For a page that shows another one of its own origin in a frame: that frame. Elements are then picked and drawn in
   * the page in it, never in this one; none while it gives `null`. The page in it needs no script.
   */
  readonly pickFrame?: () => HTMLIFrameElement | null;
  /** What the page knows of a picked element beside its description, for whoever frames the page; see `picked`. */
  readonly aboutOf?: (element: Element) => string | null;
  /** Makes the picker. Defaults to an {@link ElementPicker}. */
  readonly createPicker?: (options: PickerOptions) => CapturePicker;
  /** Draws an element, leaving out the child's own overlay. Defaults to {@link captureScreenshot}. */
  readonly capture?: (element: Element, exclude: Node) => Promise<ScreenshotResult>;
  readonly page?: CaptureChildPage;
}

export interface CaptureChild {
  /** Stops picking, removes the overlay and every listener. */
  dispose(): void;
}

function mayFrame(origin: string, allowed: readonly string[] | undefined): boolean {
  return allowed ? allowed.includes(origin) : LOOPBACK_HOSTS.has(new URL(origin).hostname);
}

/**
 * The height of the page's content in CSS pixels, which shrinks again when the content does: down to the bottom of
 * `content` when it has a box, else the document's own height.
 */
function documentHeight(content: Element | null): number {
  const box = content?.getBoundingClientRect();
  if (box && box.height > 0) return Math.ceil(box.bottom + window.scrollY);
  const root = document.documentElement.getBoundingClientRect().height;
  return Math.ceil(Math.max(root, document.body?.scrollHeight ?? 0));
}

async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // In pieces: one call with every byte as an argument overflows the stack for a large image.
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

/** The colour painted behind an element: the first background up its ancestors that is not transparent. */
export function backdropOf(element: Element): string | null {
  const view = element.ownerDocument.defaultView;
  if (!view) return null;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const color = view.getComputedStyle(node).backgroundColor;
    if (color && color !== "transparent" && !/^rgba\(.*,\s*0\)$/u.test(color)) return color;
  }
  return null;
}

/**
 * Paints a screenshot on the colour the element sits on. An element is drawn alone, on nothing, so light text of
 * a dark page would be unreadable on a light surface. The screenshot is returned as it is where that cannot be done.
 */
async function onBackdrop(png: Blob, color: string | null): Promise<Blob> {
  if (color === null || typeof createImageBitmap !== "function") return png;
  try {
    const image = await createImageBitmap(png);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) return png;
    context.fillStyle = color;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    image.close();
    return await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob ?? png), "image/png"));
  } catch {
    return png;
  }
}

/** The element that holds the picker's outlines in a shadow root, so page styles never reach them. */
function overlayHost(): HTMLElement {
  const host = document.createElement("div");
  host.setAttribute("data-devroll-capture", "");
  host.style.setProperty("display", "contents", "important");
  const root = host.attachShadow({ mode: "open" });
  if ("adoptedStyleSheets" in root && typeof CSSStyleSheet === "function" && "replaceSync" in CSSStyleSheet.prototype) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(PICKER_CSS);
    root.adoptedStyleSheets = [sheet];
  } else {
    root.append(Object.assign(document.createElement("style"), { textContent: PICKER_CSS }));
  }
  document.documentElement.append(host);
  return host;
}

/**
 * The framed page's end of the bridge. It does nothing, and returns `null`, unless the page is framed, its URL fragment
 * is `#dp=<nonce>&parent=<origin>`, and that origin may frame it. Otherwise it tells the parent `ready`, `resized`
 * and `slots`, lets the parent pick an element (`hover`, `picked`, `pick-cancelled`) and answers `capture` with a PNG.
 * It posts only to the parent's origin and reads only messages from that window and origin that carry the nonce.
 */
export function startCaptureChild(options: CaptureChildOptions): CaptureChild | null {
  const page = options.page ?? { hash: location.hash, parent: window.parent === window ? null : window.parent };
  const fragment = readTileFragment(page.hash);
  const parent = page.parent;
  if (!parent || !fragment || !mayFrame(fragment.parentOrigin, options.allowedParentOrigins)) return null;
  const { nonce, parentOrigin } = fragment;

  const renderSlot = new RenderSlot();
  const draw = options.capture
    ?? ((element: Element, exclude: Node) => captureScreenshot(element, exclude, renderSlot, { maxBytes: MAX_BRIDGE_PNG_BYTES }));
  let host: HTMLElement | null = null;
  let picker: CapturePicker | null = null;
  let picked: Element | null = null;
  let removeCrosshair: (() => void) | null = null;
  let disposed = false;
  let lastHeight = 0;
  let lastFrame = 0;
  /** Whether the parent was asked for the frame's former height, to see whether the page shrinks with it. */
  let checking = false;

  const post = (message: CaptureChildMessage): void => {
    if (!disposed) parent.postMessage(envelope(nonce, message), parentOrigin);
  };
  const describe = (element: Element) => describeTarget(element, (each) => options.readSourceLocation(each));
  const overlay = (): HTMLElement => (host ??= overlayHost());

  let picking = false;
  const stopPicking = (): void => {
    picking = false;
    picker?.stop();
    removeCrosshair?.();
    removeCrosshair = null;
  };

  /** The document people pick in: this page's, or that of the page it shows. */
  const pickDocument = (): Document | null => (options.pickFrame ? options.pickFrame()?.contentDocument ?? null : document);
  const elementAt = (event: Event): Element | null => {
    const frame = options.pickFrame?.();
    const page = pickDocument();
    if (!frame || !page || !(event instanceof MouseEvent)) return null;
    const { left, top } = frame.getBoundingClientRect();
    const element = page.elementFromPoint(event.clientX - left, event.clientY - top);
    return element === page.documentElement ? page.body : element;
  };

  const startPicking = (): void => {
    const root = overlay();
    picker ??= (options.createPicker ?? ((each: PickerOptions) => new ElementPicker(each)))({
      host: root,
      container: root.shadowRoot!,
      onPick: (element) => {
        const target = describe(element);
        if (!target) {
          post({ type: "error", message: "This element cannot be picked: no selector names it." });
          return false;
        }
        picked = element;
        const about = options.aboutOf?.(element) ?? null;
        post({ type: "picked", target, pageUrl: location.href.split("#", 1)[0]!, ...(about === null ? {} : { about }) });
        return true;
      },
      onEscape: () => {
        stopPicking();
        post({ type: "pick-cancelled" });
        return true;
      },
      onHover: (element) => post({ type: "hover", target: element ? describe(element) : null }),
      ...(options.pickFrame ? { elementOf: elementAt } : {}),
    });
    picker.start();
    picking = true;
    removeCrosshair ??= installCrosshair(document);
  };

  const find = (selector: string): Element | null => {
    try {
      return pickDocument()?.querySelector(selector) ?? null;
    } catch {
      return null;
    }
  };

  const capture = async (requestId: string, selector: string | null): Promise<void> => {
    const failed = (reason: string): void => post({ type: "captured", requestId, pngBase64: null, reason });
    const element = selector !== null ? find(selector) : picked?.ownerDocument === pickDocument() ? picked : null;
    if (!element) return failed(selector === null ? "No element is picked." : "No element matches the selector.");
    try {
      const result = await draw(element, overlay());
      if (!result.ok) return failed(result.reason);
      post({ type: "captured", requestId, pngBase64: await base64Of(await onBackdrop(result.png, backdropOf(element))), reason: null });
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    }
  };

  const contentRoot = (): Element | null => options.contentRoot?.() ?? null;
  const ready = (): void => {
    lastHeight = documentHeight(contentRoot());
    lastFrame = window.innerHeight;
    post({ type: "ready", slots: options.getSlots(), documentHeight: lastHeight, title: document.title });
  };

  const handle = (message: CaptureParentMessage): void => {
    switch (message.type) {
      case "hello":
        return ready();
      case "pick-start":
        return startPicking();
      case "pick-stop":
        return stopPicking();
      case "clear-pick":
        picked = null;
        return picker?.clearPick();
      case "capture":
        return void capture(message.requestId, message.selector);
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (event.origin !== parentOrigin || event.source !== parent) return;
    const message = parseParentMessage(event.data, nonce);
    if (!message) return;
    try {
      handle(message);
    } catch (error) {
      post({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
  window.addEventListener("message", onMessage);
  // After the page's own handlers: an Escape the page used, to close its own dialog for one, stays with the page.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && !event.defaultPrevented && !picking) post({ type: "escape" });
  };
  window.addEventListener("keydown", onKeyDown);

  const unsubscribeSlots = options.subscribeSlots(() => post({ type: "slots", slots: options.getSlots() }));

  /**
   * Reports a new height. The parent makes the frame that high, so a page that is always taller than its frame (a
   * header above a `100vh` part) would grow for ever: when the page grew at least as much as its frame, the frame's
   * former height is asked for, or a window's when that was lower. A page whose height does not follow the frame then
   * only had more content, and gets it. A page that comes to exactly the height of a low frame may only fill it, after
   * it was measured while empty: it is given a window's height once, and its own back when it does not follow.
   */
  const measure = (): void => {
    const height = documentHeight(contentRoot());
    const former = lastFrame;
    const grown = window.innerHeight - former;
    const by = height - lastHeight;
    if (grown === 0 && by === 0) return;
    const follows = grown !== 0 && by / grown >= 1;
    const checked = checking;
    const fills = by !== 0 && grown <= 0 && height === window.innerHeight && height < WINDOW_HEIGHT;
    checking = !checked && (fills || (follows && grown > 0));
    lastFrame = window.innerHeight;
    lastHeight = height;
    if (checking) post({ type: "resized", documentHeight: Math.max(former, WINDOW_HEIGHT) });
    else if (checked ? !follows : by !== 0) post({ type: "resized", documentHeight: height });
  };
  let settle: ReturnType<typeof setTimeout> | undefined;
  const changed = (): void => {
    clearTimeout(settle);
    settle = setTimeout(measure, RESIZE_SETTLE_MS);
  };
  window.addEventListener("resize", changed);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(changed) : null;
  observer?.observe(document.documentElement);
  if (document.body) observer?.observe(document.body);
  const observedContent = contentRoot();
  if (observedContent) observer?.observe(observedContent);

  ready();

  return {
    dispose() {
      if (disposed) return;
      stopPicking();
      disposed = true;
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", changed);
      unsubscribeSlots();
      observer?.disconnect();
      clearTimeout(settle);
      host?.remove();
    },
  };
}
