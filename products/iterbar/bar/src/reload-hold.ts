import { h } from "./dom.js";
import { icon } from "./icons.js";

/** What of the user's work in the bar a page reload would cut short. */
export interface BusyState {
  readonly composerOpen: boolean;
  readonly composerText: string;
  /** Drafts in the tray. */
  readonly drafts: number;
  /** A comment posted to the daemon and not yet answered. */
  readonly posting: boolean;
  /** Send all is running. */
  readonly sendingBatch: boolean;
  /** A message to the built-in agent is being written, in a thread's chat or the Chat sheet. */
  readonly agentText?: boolean;
  /** The built-in agent is in the middle of a turn: its steps and questions show on this page. */
  readonly agentRunning?: boolean;
}

/**
 * Whether the bar holds a reload: a comment is being written, waits in the tray or is on its way to the daemon, or
 * the user is writing to the built-in agent or following a turn of it.
 */
export function isBusy(state: BusyState): boolean {
  return state.composerOpen || state.composerText.length > 0 || state.drafts > 0 || state.posting || state.sendingBatch
    || state.agentText === true || state.agentRunning === true;
}

export interface ReloadHoldOptions {
  readonly state: () => BusyState;
  /** The first reload was held: show the chip. */
  readonly onShow: () => void;
  readonly reload?: () => void;
}

/**
 * Holds the dev server's full reloads while the bar is busy, and offers them as one "Update ready, reload" chip. The
 * chip stays until it is clicked, also once the bar is idle, so the page never reloads under the user on its own.
 */
export class ReloadHold {
  readonly chip = h("button", { type: "button", class: "primary update-chip", "data-role": "update-ready" },
    icon("reload"), "Update ready, reload");
  readonly #options: ReloadHoldOptions;
  #waiting = false;

  constructor(options: ReloadHoldOptions) {
    this.#options = options;
    this.chip.addEventListener("click", options.reload ?? (() => location.reload()));
  }

  /** Whether a held reload waits for the user. */
  get waiting(): boolean {
    return this.#waiting;
  }

  /** Asked for each full reload of the page: `true` holds it, while the bar is busy or an earlier one waits for the user. */
  hold(): boolean {
    if (this.#waiting) return true;
    if (!isBusy(this.#options.state())) return false;
    this.#waiting = true;
    this.#options.onShow();
    return true;
  }
}
