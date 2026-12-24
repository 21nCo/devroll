import { EVIDENCE_WINDOW_AFTER_MS, EVIDENCE_WINDOW_BEFORE_MS, type Feedback } from "@iterbar/core";
import { h } from "../dom.js";

/** How often the composer's and the draft tray's counts of recent events are brought up to date. */
export const EVIDENCE_COUNT_REFRESH_MS = 1000;

const BEFORE_SECONDS = EVIDENCE_WINDOW_BEFORE_MS / 1000;
const AFTER_SECONDS = EVIDENCE_WINDOW_AFTER_MS / 1000;

/** "1 event", "3 events". */
export function formatEventCount(count: number): string {
  return `${count} ${count === 1 ? "event" : "events"}`;
}

/**
 * What a draft in the tray shows about its evidence. `pending`: attached, its window not yet open (it opens when Send all
 * is pressed, so the tray shows how many events the last 30 s hold); `collecting` and `ready`: Send all is sending it.
 */
export type DraftEvidenceView =
  | { readonly state: "pending" }
  | { readonly state: "collecting" | "ready"; readonly eventCount: number };

/** The line a draft shows about its evidence; `recentCount` is how many events the last 30 s hold. */
export function draftEvidenceText(evidence: DraftEvidenceView | null, recentCount: number): string {
  if (!evidence) return "No evidence attached";
  if (evidence.state === "pending") {
    return `Evidence attached when sent: ${formatEventCount(recentCount)} in the last ${BEFORE_SECONDS} s`;
  }
  if (evidence.state === "collecting") return `Evidence: ${formatEventCount(evidence.eventCount)} so far, collecting ${AFTER_SECONDS} s more`;
  return `Evidence: ${formatEventCount(evidence.eventCount)} attached`;
}

/** The thread list's note on a sent item's evidence, or `null` when it has none. */
export function threadEvidenceText(feedback: Pick<Feedback, "evidence">): string | null {
  return feedback.evidence ? `Evidence: ${formatEventCount(feedback.evidence.window.eventCount)}` : null;
}

/**
 * The composer's evidence option: a checkbox, on for each new comment, that attaches the network, WebSocket, and
 * masked console and error events from {@link EVIDENCE_WINDOW_BEFORE_MS} before the comment is sent to
 * {@link EVIDENCE_WINDOW_AFTER_MS} after it, with how many events the last 30 seconds hold so far. Unticking it removes
 * the attachment before the comment is sent.
 */
export class EvidenceToggle {
  readonly element: HTMLElement;
  readonly #checkbox = h("input", { type: "checkbox", id: "iterbar-composer-evidence", "data-role": "composer-evidence", checked: true });
  readonly #count = h("span", { class: "evidence-count muted", "data-role": "composer-evidence-count", "aria-live": "off" });
  readonly #recentCount: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #collecting = false;
  #enabled = true;
  /** The composer is open (between {@link start} and {@link reset}). */
  #open = false;
  /** The bar is out of the document: the count waits for {@link resume}. */
  #paused = false;

  constructor(recentCount: () => number) {
    this.#recentCount = recentCount;
    this.#checkbox.checked = true;
    this.element = h("div", { class: "composer-evidence", "data-role": "composer-evidence-row" },
      this.#checkbox,
      h("label", { for: "iterbar-composer-evidence" }, "Attach console and network evidence"),
      this.#count);
    this.#checkbox.addEventListener("change", () => this.#render());
  }

  /** Whether the comment goes with its evidence. */
  get attached(): boolean {
    return this.#enabled && this.#checkbox.checked;
  }

  set attached(attached: boolean) {
    this.#checkbox.checked = attached;
    this.#render();
  }

  /**
   * Off (the bar records no evidence), the option is hidden and no comment is attached any; on again with the composer
   * open, its count is brought up to date and kept so.
   */
  setEnabled(enabled: boolean): void {
    this.#enabled = enabled;
    this.element.hidden = !enabled;
    this.#follow();
  }

  /** Starts keeping the count up to date (the composer opened); calling it again only refreshes the count. */
  start(): void {
    this.#open = true;
    this.#follow();
  }

  /** Stops the count and ticks the box again for the next comment (the composer closed). */
  reset(): void {
    this.#open = false;
    this.#follow();
    this.#checkbox.checked = true;
    this.setCollecting(false);
  }

  /** The bar left the document: the count stops, even when the composer stays open for a comment being posted. */
  pause(): void {
    this.#paused = true;
    this.#follow();
  }

  /** The bar is back in the document: a composer still open counts again. */
  resume(): void {
    this.#paused = false;
    this.#follow();
  }

  /** Keeps the count refreshed while the composer is open, evidence on and the bar in the document, and only then. */
  #follow(): void {
    if (this.#open && this.#enabled && !this.#paused) {
      this.#render();
      this.#timer ??= setInterval(() => this.#render(), EVIDENCE_COUNT_REFRESH_MS);
    } else if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** While a comment is being sent the choice is fixed; `collecting` says its evidence is still being gathered. */
  setBusy(busy: boolean): void {
    this.#checkbox.disabled = busy;
    if (!busy) this.setCollecting(false);
  }

  setCollecting(collecting: boolean): void {
    this.#collecting = collecting;
    this.#render();
  }

  #render(): void {
    if (!this.#checkbox.checked) {
      this.#count.textContent = "Not attached";
      return;
    }
    if (this.#collecting) {
      this.#count.textContent = `Collecting ${AFTER_SECONDS} s more…`;
      return;
    }
    this.#count.textContent = `${formatEventCount(this.#recentCount())} in the last ${BEFORE_SECONDS} s`;
  }
}
