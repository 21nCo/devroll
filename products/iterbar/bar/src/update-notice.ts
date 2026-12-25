import type { Announcement } from "@iterbar/core";
import { h } from "./dom.js";

/** In the tab's `sessionStorage`: the announcement it showed last, and which load of the page showed it. */
const SHOWN_KEY = "iterbar:update-shown";

/**
 * Whether an earlier load of this tab's page already showed `announcement`: the page has loaded since, so its update is
 * no longer coming. Otherwise records it as shown by this load. Without storage, or in a frame (which shares the tab's
 * storage with the page around it), nothing is remembered.
 */
function shownByEarlierLoad({ announcedAt }: Announcement): boolean {
  if (window.parent !== window) return false;
  try {
    const load = String(performance.timeOrigin);
    const [shownAt, shownBy] = (sessionStorage.getItem(SHOWN_KEY) ?? "").split(" ");
    if (shownAt === announcedAt && shownBy !== load) return true;
    sessionStorage.setItem(SHOWN_KEY, `${announcedAt} ${load}`);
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
