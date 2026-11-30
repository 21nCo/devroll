import { SCHEMA_VERSION, type ActiveVariant, type FeedbackDraft, type SlotState } from "@iterbar/core";
import { h } from "./dom.js";

/** Longest note sent with a choice, as for a comment. */
const MAX_NOTE_LENGTH = 20_000;

/**
 * The `choose_variant` feedback that tells the agent to keep `choice` and delete the slot's other variants. Like a
 * comment, it is filed under the page URL the slots are reported for, and carries the page's selections, the chosen
 * one included. It has no target element and no screenshot: the choice is about the slot, not one element.
 */
export function chooseVariantDraft(
  choice: ActiveVariant, note: string, pageUrl: string, activeVariants: readonly ActiveVariant[],
): FeedbackDraft {
  // The chosen variant is the slot's active one where the page has it; it is added or replaced so the record agrees.
  const others = activeVariants.filter((entry) => entry.slot !== choice.slot);
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "choose_variant",
    text: note.trim(),
    pageUrl,
    target: null,
    activeVariants: [...others, { slot: choice.slot, variant: choice.variant }],
    choice: { slot: choice.slot, variant: choice.variant },
    screenshotUnavailableReason: null,
    evidenceWindow: null,
  };
}

export interface ChooseWinnerOptions {
  /** Sends the choice and its note; rejects with a message for the user. */
  readonly send: (choice: ActiveVariant, note: string) => Promise<void>;
}

/**
 * "Choose as winner" under a slot's variants: marks the variant shown now as the one to keep. A first press asks for
 * confirmation, with an optional note, since the agent then deletes the other variants; sending posts a
 * `choose_variant` feedback item. A slot with a single variant has nothing to choose, so the control is hidden.
 */
export class ChooseWinner {
  readonly element: HTMLElement;
  readonly #options: ChooseWinnerOptions;
  readonly #start = h("button", { type: "button", class: "choose-start", "data-role": "choose-winner" });
  readonly #question = h("p", { class: "choose-question", "data-role": "choose-question", id: "iterbar-choose-question" });
  readonly #note = h("textarea", {
    class: "composer-text", "data-role": "choose-note", rows: "2", maxlength: String(MAX_NOTE_LENGTH),
    placeholder: "Note for your agent (optional)", "aria-label": "Note for your agent (optional)",
    "aria-describedby": "iterbar-choose-question",
  });
  readonly #send = h("button", { type: "button", class: "primary", "data-role": "choose-send" }, "Send choice");
  readonly #cancel = h("button", { type: "button", "data-role": "choose-cancel" }, "Cancel");
  readonly #confirm = h("div", { class: "choose-confirm", "data-role": "choose-confirm", hidden: true },
    this.#question, this.#note, h("div", { class: "draft-actions" }, this.#send, this.#cancel));
  readonly #status = h("p", { class: "muted choose-status", "data-role": "choose-status", role: "status" });
  #slot: SlotState | null = null;
  #sending = false;

  constructor(options: ChooseWinnerOptions) {
    this.#options = options;
    this.element = h("div", { class: "choose", "data-role": "choose", hidden: true }, this.#start, this.#confirm, this.#status);
    this.#start.addEventListener("click", () => this.#open());
    this.#cancel.addEventListener("click", () => this.#close(true));
    this.#send.addEventListener("click", () => void this.#submit());
    this.#confirm.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        this.#close(true);
      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        void this.#submit();
      }
    });
  }

  /** Follows the slot the panel shows, or `null` when it shows none. Another slot closes an open confirmation. */
  update(slot: SlotState | null): void {
    const previous = this.#slot;
    this.#slot = slot && slot.variants.length > 1 ? slot : null;
    if (previous?.slot !== this.#slot?.slot) {
      this.#close(false);
      this.#status.textContent = "";
    }
    this.element.hidden = this.#slot === null;
    if (!this.#slot) return;
    const { slot: name, activeVariant } = this.#slot;
    this.#start.textContent = `Choose ${activeVariant} as the winner`;
    this.#start.title = `Ask your agent to keep ${activeVariant} of ${name} and delete its other variants`;
    this.#question.textContent = `Keep ${activeVariant} of ${name}? Your agent deletes the other ${this.#slot.variants.length - 1} `
      + `${this.#slot.variants.length === 2 ? "variant" : "variants"}.`;
  }

  #open(): void {
    if (!this.#slot || this.#sending) return;
    this.#status.textContent = "";
    this.#start.hidden = true;
    this.#confirm.hidden = false;
    this.#note.focus();
  }

  #close(focusStart: boolean): void {
    if (this.#sending) return;
    this.#confirm.hidden = true;
    this.#start.hidden = false;
    this.#note.value = "";
    if (focusStart && !this.element.hidden) this.#start.focus();
  }

  async #submit(): Promise<void> {
    const slot = this.#slot;
    if (!slot || this.#sending || this.#confirm.hidden) return;
    // The variant shown when Send is pressed, which the question names.
    const choice = { slot: slot.slot, variant: slot.activeVariant };
    this.#sending = true;
    this.#send.disabled = true;
    this.#cancel.disabled = true;
    this.#status.textContent = "Sending…";
    try {
      await this.#options.send(choice, this.#note.value);
      this.#sending = false;
      this.#close(true);
      this.#status.textContent = `Sent: your agent keeps ${choice.variant} of ${choice.slot}.`;
    } catch (error) {
      this.#status.textContent = `The choice was not sent: ${(error as Error).message}`;
    } finally {
      this.#sending = false;
      this.#send.disabled = false;
      this.#cancel.disabled = false;
    }
  }
}
