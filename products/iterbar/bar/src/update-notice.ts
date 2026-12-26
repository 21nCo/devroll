import type { Announcement } from "@iterbar/core";
import { h } from "./dom.js";

/** In the tab's `sessionStorage`: the latest announcement and the load that showed it in each preview. */
const SHOWN_KEY = "iterbar:update-shown-by-preview";

interface ShownAnnouncement {
  announcedAt: string;
  loads: Record<string, number>;
}

/** Fallback for browsers without the Navigation API. Even a cross-origin parent exposes its child window indexes. */
function framePath(): string {
  let path = "top";
  let frame: Window = window;
  while (frame.parent !== frame) {
    const parent = frame.parent;
    let index = 0;
    while (index < parent.length && parent[index] !== frame) index++;
    path = `${index}/${path}`;
    frame = parent;
  }
  return path;
}

/**
 * A preview's first same-origin navigation entry survives reload and is distinct from the opener's and sibling
 * frames' entries, even when they share or copy storage. A new load of that preview dismisses a notice it saw.
 */
function shownByEarlierLoad({ announcedAt }: Announcement): boolean {
  try {
    const navigation = (globalThis as { navigation?: { entries(): { key: string }[] } }).navigation;
    const entry = navigation?.entries()[0]?.key;
    const preview = entry || framePath();
    const load = performance.timeOrigin;
    const shown = JSON.parse(sessionStorage.getItem(SHOWN_KEY) ?? "null") as ShownAnnouncement | null;
    const loads = shown?.announcedAt === announcedAt ? shown.loads : {};
    // On older browsers a new tab or frame can reuse this path. Its first navigation can show the notice again.
    const timing = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const shownBy = loads[preview];
    if (shownBy === load) return false;
    if (shownBy !== undefined && (entry || timing?.type !== "navigate")) return true;
    loads[preview] = load;
    sessionStorage.setItem(SHOWN_KEY, JSON.stringify({ announcedAt, loads } satisfies ShownAnnouncement));
  } catch {
    // Storage is unavailable or full.
  }
  return false;
}

/**
 * The "Update coming: <note>" notice: the daemon's current update announcement, until it expires, is cleared or
 * replaced, or the page loads again. It expires on its own too, so it also goes away while the daemon is unreachable.
 */
export class UpdateNotice {
  readonly element = h("div", { class: "update-notice", "data-role": "update-coming" });
  readonly #onChange: (text: string | null) => void;
  #announcement: Announcement | null = null;
  #expiry: ReturnType<typeof setTimeout> | null = null;

  /** `onChange` gets the text now shown, or `null` when the notice goes away. */
  constructor(onChange: (text: string | null) => void) {
    this.#onChange = onChange;
  }

  /** Whether there is a notice to show. */
  get showing(): boolean {
    return this.#announcement !== null;
  }

  /** Shows `announcement` in place of any other; `null` removes the notice. */
  update(announcement: Announcement | null): void {
    // Read again after a reconnect: the notice stays as it is.
    if (announcement && announcement.announcedAt === this.#announcement?.announcedAt && announcement.note === this.#announcement.note) return;
    if (this.#expiry !== null) clearTimeout(this.#expiry);
    this.#expiry = null;
    // The daemon runs on this machine, so both read one clock. The lifetime caps the wait if that clock was set back.
    const left = announcement === null ? 0
      : Math.min(Date.parse(announcement.expiresAt) - Date.now(), Date.parse(announcement.expiresAt) - Date.parse(announcement.announcedAt));
    const next = announcement !== null && left > 0 && !shownByEarlierLoad(announcement) ? announcement : null;
    if (next === null && this.#announcement === null) return;
    this.#announcement = next;
    if (next) this.#expiry = setTimeout(() => this.update(null), left);
    const text = next && `Update coming: ${next.note}`;
    this.element.textContent = text;
    this.#onChange(text);
  }
}
