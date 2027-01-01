/**
 * What the page of a tile leaves to the canvas around it. The page takes every click and key itself, so it tells the
 * canvas where it was pressed, passes on the scrolling it has no use for, and says when Space is held to pan. The
 * messages are the contract's (`pageInputMessageSchema`), which drops one that is out of its limits.
 * Browser code: it imports nothing but types.
 */
import type { FullPageViewport, PageInputMessage } from "@designplane/core";
import { readTileFragment, TILE_PARAMETER, type TileFragment } from "@devroll/capture";

/** `PAGE_INPUT_LIMITS` of the contract, which a test compares: the contract's checks are not loaded into the page. */
export const LIMITS = Object.freeze({ x: 16_384, y: 1_000_000, delta: 10_000, path: 2048, parts: 100 });
const LINE_HEIGHT = 16;
const SCROLLS = /^(auto|scroll|overlay)$/;

const within = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** Whether a box that scrolls still has room to go that way. */
function hasRoom(position: number, size: number, client: number, delta: number): boolean {
  if (delta === 0) return false;
  return delta < 0 ? position > 0 : position + client < size - 1;
}

/** Whether something between the pointer and the document can take this step. */
export function pageScrolls(path: readonly EventTarget[], deltaX: number, deltaY: number, view: Window = window): boolean {
  const root = view.document.scrollingElement;
  for (const node of path) {
    if (!(node instanceof Element) || node === root || node === view.document.body) continue;
    const style = view.getComputedStyle(node);
    if (SCROLLS.test(style.overflowY) && hasRoom(node.scrollTop, node.scrollHeight, node.clientHeight, deltaY)) return true;
    if (SCROLLS.test(style.overflowX) && hasRoom(node.scrollLeft, node.scrollWidth, node.clientWidth, deltaX)) return true;
  }
  if (!root) return false;
  const locked = [root, view.document.body].some((node) => /^(hidden|clip)$/.test(view.getComputedStyle(node).overflowY));
  return (!locked && hasRoom(root.scrollTop, root.scrollHeight, view.innerHeight, deltaY)) || hasRoom(root.scrollLeft, root.scrollWidth, view.innerWidth, deltaX);
}

/** The path a click leads this page to; null when the page used the click itself, or it opens or stays elsewhere. */
export function linkedPath(event: MouseEvent, view: Window = window): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement && node.hasAttribute("href"));
  if (!link || link.hasAttribute("download") || !/^(|_self)$/.test(link.target)) return null;
  const { origin, pathname, search } = view.location;
  if (link.origin !== origin || (link.pathname === pathname && link.search === search && link.hash !== "")) return null;
  const path = `${link.pathname}${link.search}${link.hash}`;
  // One the canvas would not take is left to the browser, so the link still leads somewhere.
  return path.length > LIMITS.path || /^\/[/\\]/.test(path) ? null : path;
}

function validPath(path: string): boolean {
  return path.length <= LIMITS.path && /^\/(?![/\\])[^\s\p{Cc}]*$/u.test(path);
}

function appPath(href: string): { route: string; hash: string } {
  const url = new URL(href);
  url.searchParams.delete(TILE_PARAMETER);
  url.searchParams.delete("iterbar");
  return { route: url.pathname + url.search, hash: readTileFragment(url.hash) ? "" : url.hash };
}

/** Same-document routing does not reach the canvas's link handler when the app handles the click first. */
function observeRoute(view: Window, send: (message: PageInputMessage) => void, signal: AbortSignal, initialUrl: string): void {
  let last = appPath(initialUrl).route;
  const changed = () => {
    const { route, hash } = appPath(view.location.href);
    if (route === last) return;
    last = route;
    const path = route + hash;
    if (validPath(path)) send({ type: "location", path });
  };
  for (const key of ["pushState", "replaceState"] as const) {
    const original = view.history[key];
    const wrapped: History[typeof key] = function (this: History, ...args) {
      original.apply(this, args);
      changed();
    };
    view.history[key] = wrapped;
    signal.addEventListener("abort", () => {
      if (view.history[key] === wrapped) view.history[key] = original;
    }, { once: true });
  }
  view.addEventListener("popstate", changed, { signal });
  changed();
}

function readViewport(event: MessageEvent, view: Window, tile: TileFragment): FullPageViewport | null {
  if (event.source !== view.parent || event.origin !== tile.parentOrigin) return null;
  const body = event.data as (Partial<FullPageViewport> & { dp?: unknown; nonce?: unknown }) | null;
  if (!body || body.dp !== 1 || body.nonce !== tile.nonce || body.type !== "full-viewport") return null;
  const { x, y, anchor } = body;
  if (typeof x !== "number" || !Number.isFinite(x) || x < -LIMITS.x || x > LIMITS.x
    || typeof y !== "number" || !Number.isFinite(y) || y < 0 || y > LIMITS.y
    || (anchor !== null && (typeof anchor !== "string" || anchor.length > LIMITS.path))) return null;
  return { type: "full-viewport", x, y, anchor };
}

/** Starts telling the canvas. Returns the function that stops it. */
export function startPageInput(send: (message: PageInputMessage) => void, view: Window = window, tile?: TileFragment, initialUrl?: string): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let held = false;
  let fullWidth = false;
  if (tile) {
    observeRoute(view, send, signal, initialUrl ?? view.location.href);
    const reportScroll = () => send({
      type: "scroll", x: within(view.scrollX, -LIMITS.x, LIMITS.x), y: within(view.scrollY, 0, LIMITS.y),
    });
    view.addEventListener("message", (event) => {
      const viewport = readViewport(event, view, tile);
      if (!viewport) return;
      fullWidth = true;
      const anchor = viewport.anchor === null ? null : view.document.getElementById(viewport.anchor);
      if (anchor) anchor.scrollIntoView({ behavior: "instant" });
      else view.scrollTo({ left: viewport.x, top: viewport.y, behavior: "instant" });
      reportScroll();
    }, { signal });
    view.addEventListener("scroll", () => { if (fullWidth) reportScroll(); }, { passive: true, signal });
  }
  const release = () => {
    if (!held) return;
    held = false;
    send({ type: "space", held: false });
  };
  // In the capture phase, so a page that stops its own events is still the tile in use.
  view.addEventListener("pointerdown", () => send({ type: "press" }), { capture: true, passive: true, signal });
  view.addEventListener("wheel", (event) => {
    if (event.defaultPrevented || fullWidth) return;
    const zoom = event.ctrlKey || event.metaKey;
    const unit = event.deltaMode === 1 ? LINE_HEIGHT : event.deltaMode === 2 ? view.innerHeight : 1;
    const sideways = event.shiftKey && event.deltaX === 0;
    const deltaX = (sideways ? event.deltaY : event.deltaX) * unit;
    const deltaY = (sideways ? 0 : event.deltaY) * unit;
    if (!zoom && pageScrolls(event.composedPath(), deltaX, deltaY, view)) return;
    event.preventDefault();
    send({
      type: "wheel", x: within(event.clientX, 0, LIMITS.x), y: within(event.clientY, 0, LIMITS.y),
      deltaX: within(deltaX, -LIMITS.delta, LIMITS.delta), deltaY: within(deltaY, -LIMITS.delta, LIMITS.delta), zoom,
    });
  }, { passive: false, signal });
  // On the window and in the bubble phase: what the page or its router does with a click comes first.
  view.addEventListener("click", (event) => {
    const path = linkedPath(event, view);
    if (path === null) return;
    event.preventDefault();
    send({ type: "link", path });
  }, { signal });
  view.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (tile && !event.repeat && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      const target = event.composedPath()[0];
      const typing = target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']") !== null);
      const key = event.key.toLowerCase();
      const action = key === "f" ? "full-width" : key === "\\" ? "full-view" : fullWidth && key === "c" ? "comment" : fullWidth && key === "s" ? "select" : null;
      if (action !== null && !typing) {
        event.preventDefault();
        send({ type: "shortcut", action });
        return;
      }
    }
    if (fullWidth || event.code !== "Space") return;
    const focused = view.document.activeElement;
    if (!held && focused !== null && focused !== view.document.body) return;
    event.preventDefault();
    if (held) return;
    held = true;
    send({ type: "space", held: true });
  }, { signal });
  view.addEventListener("keyup", (event) => { if (event.code === "Space") release(); }, { signal });
  view.addEventListener("blur", release, { signal });
  return () => controller.abort();
}
