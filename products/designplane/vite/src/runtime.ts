import { BRIDGE_VERSION, readStampedLocation, readTileFragment, startCaptureChild, type CaptureChild, type CaptureChildOptions, type SlotState, type TileFragment } from "@devroll/capture";
import type { PageInputMessage } from "@designplane/core";
import { startPageInput } from "./page-input.js";
import { startScreenLinks, type LinkPage, type PreviewRoutes, type ScreenLinks } from "./links.js";
import { FRAME_MOUNT_ID } from "./mount-id.js";

/** The part of the variants registry's page API (`window.__ITERBAR__`) the runtime reads. */
interface VariantsPageApi {
  getSnapshot(): unknown;
  subscribe(listener: () => void): () => void;
}

const PAGE_API_GLOBAL = "__ITERBAR__";
const STARTED_GLOBAL = "__DESIGNPLANE_CLIENT__";
/** How often the page is checked for a variants registry that was not there yet. */
const REGISTRY_POLL_MS = 500;

function variantsApi(): VariantsPageApi | null {
  const candidate = (globalThis as Record<string, unknown>)[PAGE_API_GLOBAL] as Partial<VariantsPageApi> | undefined;
  return candidate && typeof candidate.getSnapshot === "function" && typeof candidate.subscribe === "function"
    ? candidate as VariantsPageApi : null;
}

const isText = (value: unknown): value is string => typeof value === "string";

/** The slots of a registry snapshot, as the bridge sends them. Entries of another shape are left out. */
export function slotsOfSnapshot(snapshot: unknown): SlotState[] {
  const slots = (snapshot as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) return [];
  return slots.flatMap((entry: Partial<Record<keyof SlotState, unknown>> | null): SlotState[] => {
    if (!entry || !isText(entry.slot) || !isText(entry.defaultVariant) || !isText(entry.activeVariant)) return [];
    if (!Array.isArray(entry.variants) || !entry.variants.every(isText)) return [];
    const { descriptions } = entry;
    const described = typeof descriptions === "object" && descriptions !== null && Object.values(descriptions).every(isText);
    return [{
      slot: entry.slot,
      variants: entry.variants,
      defaultVariant: entry.defaultVariant,
      activeVariant: entry.activeVariant,
      ...(described ? { descriptions: descriptions as Record<string, string> } : {}),
    }];
  });
}

function currentSlots(): SlotState[] {
  try {
    return slotsOfSnapshot(variantsApi()?.getSnapshot());
  } catch {
    return [];
  }
}

/** Follows the registry's changes. A registry that is installed later (with the page's first slot) is picked up then. */
function subscribeSlots(listener: () => void): () => void {
  let unsubscribe: (() => void) | null = null;
  const attach = (): boolean => {
    const api = variantsApi();
    if (api) unsubscribe = api.subscribe(() => listener());
    return api !== null;
  };
  if (attach()) return () => unsubscribe?.();
  const timer = setInterval(() => {
    if (!attach()) return;
    clearInterval(timer);
    listener();
  }, REGISTRY_POLL_MS);
  return () => {
    clearInterval(timer);
    unsubscribe?.();
  };
}

/**
 * The origins the canvas at `canvasUrl` may be open under: its own only. The daemon listens on that one address and
 * answers no other name, so another account's program could be behind the same port of another loopback name.
 */
export function canvasOrigins(canvasUrl: string): string[] {
  return [new URL(canvasUrl).origin];
}

/**
 * The canvas origins the dev server names; none when it cannot say, so no page may frame this one then. `undefined`,
 * which leaves it to any page on this machine, only when the caller asked for no check.
 */
export async function allowedParents(configUrl: string | null): Promise<string[] | undefined> {
  if (configUrl === null) return undefined;
  try {
    const response = await fetch(configUrl, { cache: "no-store", credentials: "same-origin" });
    const body = await response.json() as { canvasUrl?: unknown } | null;
    return response.ok && typeof body?.canvasUrl === "string" ? canvasOrigins(body.canvasUrl) : [];
  } catch {
    return [];
  }
}

/** Read as the module loads: a router may rewrite the URL before the runtime starts. */
const initialHash = typeof location === "undefined" ? "" : location.hash;
const initialUrl = typeof location === "undefined" ? undefined : location.href;

export interface DesignplaneClientOptions {
  /** The dev server's Designplane config route, or `null` to skip asking it. */
  readonly configUrl: string | null;
  /** Where the previews and the list of screens are, so links between screens stay among the previews. */
  readonly links?: { readonly screensUrl: string; readonly routes: PreviewRoutes };
  /** Called once the canvas is known, with the way to tell it something. */
  readonly connected?: (send: (message: PageInputMessage) => void, tile: TileFragment) => void;
  /** On the page around a plugin's page: elements are picked and drawn in the page in this frame, and what each shows. */
  readonly inner?: Required<Pick<CaptureChildOptions, "pickFrame" | "aboutOf">>;
}

/** The page as the link handling uses it. `framed` pages keep their URL, which the canvas gave them. */
function linkPage(framed: boolean): LinkPage {
  return {
    href: () => location.href,
    assign: (url) => location.assign(url),
    scrollTo(hash) {
      let id = hash.replace(/^#/, "");
      try {
        id = decodeURIComponent(id);
      } catch { /* The name is looked up as written. */ }
      if (id !== "" && !framed) location.hash = hash;
      else if (id !== "") document.getElementById(id)?.scrollIntoView();
      else window.scrollTo(0, 0);
    },
    onClick(listener) {
      // On the window, after the page's own handlers: a click they used is theirs.
      window.addEventListener("click", listener);
      return () => window.removeEventListener("click", listener);
    },
    fetchScreens: async (url) => (await fetch(url, { cache: "no-store", credentials: "same-origin" })).json() as Promise<unknown>,
  };
}

let screenLinks: ScreenLinks | null = null;

/** Reads the screens' paths again. The client module calls it when the dev server reports a changed layout. */
export function refreshScreenLinks(): void {
  void screenLinks?.refresh();
}

/**
 * Starts the Designplane runtime on this page, once. On a frame's or a screen's page it follows links between
 * screens (see `startScreenLinks`). On a page the Designplane canvas frames, it also answers the canvas with the
 * page's variants slots, picked elements (with `data-iterbar-src` source locations, where the Iterbar plugin stamps
 * them) and screenshots; it resolves to `null` on a page that is not framed with the canvas's fragment.
 */
export async function startDesignplaneClient(options: DesignplaneClientOptions): Promise<CaptureChild | null> {
  const page = globalThis as Record<string, unknown>;
  if (typeof window === "undefined" || page[STARTED_GLOBAL]) return null;
  page[STARTED_GLOBAL] = true;
  const fragment = window.parent !== window && /(^#|&)dp=/.test(initialHash) ? readTileFragment(initialHash) : null;
  const child = fragment === null ? Promise.resolve(null) : allowedParents(options.configUrl).then((allowedParentOrigins) => startCaptureChild({
    getSlots: currentSlots,
    subscribeSlots,
    // A plugin's page is no source of the project, whatever it says.
    readSourceLocation: options.inner ? () => null : readStampedLocation,
    // A frame's page holds the frame alone; an app route has no such element and is measured by its document.
    contentRoot: () => document.getElementById(FRAME_MOUNT_ID),
    ...options.inner,
    ...(allowedParentOrigins ? { allowedParentOrigins } : {}),
    page: { hash: initialHash, parent: window.parent },
  }));
  if (fragment !== null) {
    void child.then((connected) => {
      if (!connected) return;
      const send = (message: PageInputMessage) => window.parent.postMessage({ dp: BRIDGE_VERSION, nonce: fragment.nonce, ...message }, fragment.parentOrigin);
      startPageInput(send, window, fragment, initialUrl);
      options.connected?.(send, fragment);
    });
  }
  if (options.links) {
    screenLinks = startScreenLinks({
      ...options.links,
      page: linkPage(fragment !== null),
      // A tile keeps showing the screen its label names: the canvas is told, and shows the other screen's tile.
      async announce({ screen, path }) {
        if (fragment === null || await child === null) return false;
        window.parent.postMessage({ dp: BRIDGE_VERSION, nonce: fragment.nonce, type: "navigate", screen, path }, fragment.parentOrigin);
        return true;
      },
    });
  }
  return child;
}
