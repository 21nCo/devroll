import { SCHEMA_VERSION, type ActiveVariant, type FeedbackDraft, type SlotState } from "@iterbar/core";
import { MAX_COMMENT_LENGTH } from "./composer.js";
import { DaemonRequestError } from "./connection.js";
import { h } from "./dom.js";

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
  /**
   * Sends the choice and its note, filed under `pageUrl`; rejects with a message for the user (a `DaemonRequestError`
   * from the daemon).
   */
  readonly send: (choice: ActiveVariant, note: string, pageUrl: string | null) => Promise<void>;
  /** The page URL the bar reports slots for now, or null when the page is not http or https. */
  readonly pageUrl: () => string | null;
}

/** The choice an open confirmation asks about: fixed when it opens, whatever the panel shows afterwards. */
interface Confirmation {
  readonly choice: ActiveVariant;
  readonly pageUrl: string | null;
  /**
   * The page's fragment (`location.hash`) when it opened. `pageUrl` drops it, so on another hash route the same slot
   * name can be another `Variants` element: a change of the fragment withdraws the confirmation like another page.
   */
  readonly fragment: string;
  /** The slot's variants, in order, as the question counted them: the agent deletes all of them but the choice. */
  readonly variants: readonly string[];
  /** Whether the panel has shown another page, slot or set of variants since it opened. */
  stale: boolean;
}

/** A choice whose send got no clear answer, so the daemon may have filed it: what the bar warns about until dismissed. */
interface Uncertain {
  readonly pageUrl: string | null;
  /** The fragment the choice was confirmed on. */
  readonly fragment: string;
  readonly slot: string;
  readonly winner: string;
  /** Its notice in the list, with a Dismiss of its own. */
  readonly element: HTMLElement;
  readonly dismiss: HTMLButtonElement;
}

/** What a stored choice says: it is recorded, and applied only if no other choice waits for the slot. */
function sentMessage(slot: string, variant: string): string {
  return `Sent: your choice of ${variant} for ${slot}. If another choice for ${slot} waits, your agent applies none `
    + "of them and asks you to archive every waiting one, then choose once more.";
}

/**
 * "Choose as winner" under a slot's variants: marks the variant shown now as the one to keep. A first press asks for
 * confirmation, with an optional note, since the agent then deletes the other variants; sending posts a
 * `choose_variant` feedback item. The confirmation names, and sends, the page, slot and variant shown when it opened,
 * against the slot's variants then; showing another page (its fragment included) or slot, or the slot with other
 * variants (a hot update or an agent's edit), withdraws it (once a send in progress settles), even when the panel
 * comes back to it, so any other send needs a confirmation of its own. A slot with a single variant has nothing to
 * choose, so the control is hidden.
 * A send that got no clear answer may have been filed: each such send keeps a notice of its own, listed whatever the
 * panel shows (no slot, a slot with one variant, another slot or page), until the user dismisses it. A later choice
 * sent for that page and slot keeps it too: the skill applies a choice only when it is the one waiting for its slot,
 * so if another choice waits, filed or unclear, the agent changes no code and asks the user to archive every waiting
 * one and choose once more; every sent message says so. The filed page has no fragment, so the skill also asks when
 * more than one element of the slot's name can render under it.
 */
export class ChooseWinner {
  readonly element: HTMLElement;
  readonly #options: ChooseWinnerOptions;
  readonly #start = h("button", { type: "button", class: "choose-start", "data-role": "choose-winner" });
  readonly #question = h("p", { class: "choose-question", "data-role": "choose-question", id: "iterbar-choose-question" });
  readonly #note = h("textarea", {
    class: "composer-text", "data-role": "choose-note", rows: "2", maxlength: String(MAX_COMMENT_LENGTH),
    placeholder: "Note for your agent (optional)", "aria-label": "Note for your agent (optional)",
    "aria-describedby": "iterbar-choose-question",
  });
  readonly #send = h("button", { type: "button", class: "primary", "data-role": "choose-send" }, "Send choice");
  readonly #cancel = h("button", { type: "button", "data-role": "choose-cancel" }, "Cancel");
  readonly #confirm = h("div", { class: "choose-confirm", "data-role": "choose-confirm", hidden: true },
    this.#question, this.#note, h("div", { class: "draft-actions" }, this.#send, this.#cancel));
  readonly #status = h("p", { class: "muted choose-status", "data-role": "choose-status", role: "status" });
  readonly #uncertainRegion = h("div", { class: "choose-uncertain", "data-role": "choose-uncertain", role: "status" });
  /** One per send that got no clear answer, oldest first. */
  #uncertain: Uncertain[] = [];
  #slot: SlotState | null = null;
  #open: Confirmation | null = null;
  #sending = false;

  constructor(options: ChooseWinnerOptions) {
    this.#options = options;
    this.element = h("div", { class: "choose", "data-role": "choose", hidden: true }, this.#start, this.#confirm, this.#status,
      this.#uncertainRegion);
    this.#start.addEventListener("click", () => this.#ask());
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

  /**
   * Follows the slot the panel shows, or `null` when it shows none. Another page or slot, or the slot with other
   * variants than the confirmation counted, withdraws an open confirmation; during a send, once it settles.
   */
  update(slot: SlotState | null): void {
    const previous = this.#slot;
    this.#slot = slot && slot.variants.length > 1 ? slot : null;
    const moved = previous?.slot !== this.#slot?.slot;
    const open = this.#open;
    if (open && (moved || !this.#stillShown(open))) open.stale = true;
    if (!this.#sending && (moved || open?.stale === true)) {
      this.#close(false);
      // Withdrawn under the user's eyes (the page or the slot's variants changed): say so. Showing another slot says nothing.
      this.#status.textContent = open && !moved ? withdrawn(open) : "";
    }
    this.#layout();
    if (!this.#slot) return;
    const { slot: name, activeVariant } = this.#slot;
    this.#start.textContent = `Choose ${activeVariant} as the winner`;
    this.#start.title = `Ask your agent to keep ${activeVariant} of ${name} and delete its other variants`;
  }

  /** The page changed (single-page navigation): an open confirmation is for the page it was opened on. */
  pageChanged(): void {
    this.update(this.#slot);
  }

  /**
   * Whether the panel still shows the confirmation's page (its fragment included) and slot, with the same variants in
   * the same order.
   */
  #stillShown(open: Confirmation): boolean {
    const shown = this.#slot;
    return this.#options.pageUrl() === open.pageUrl && location.hash === open.fragment
      && shown?.slot === open.choice.slot
      && shown.variants.length === open.variants.length
      && shown.variants.every((variant, index) => variant === open.variants[index]);
  }

  #ask(): void {
    if (!this.#slot || this.#sending) return;
    const { slot, activeVariant, variants } = this.#slot;
    this.#open = {
      choice: { slot, variant: activeVariant }, pageUrl: this.#options.pageUrl(), fragment: location.hash,
      variants: [...variants], stale: false,
    };
    const others = variants.length - 1;
    this.#question.textContent = `Keep ${activeVariant} of ${slot}? Your agent deletes the other ${others} `
      + `${others === 1 ? "variant" : "variants"}.`;
    this.#status.textContent = "";
    this.#note.value = "";
    this.#layout();
    this.#note.focus();
  }

  #close(focusStart: boolean): void {
    if (this.#sending) return;
    this.#open = null;
    this.#note.value = "";
    this.#layout();
    if (focusStart && !this.#start.hidden) this.#start.focus();
  }

  /**
   * The start button and the confirmation follow the slot shown; the notices of unclear sends do not, so the chooser
   * stays shown while any is listed.
   */
  #layout(): void {
    const shown = this.#slot !== null;
    this.element.hidden = !shown && this.#uncertain.length === 0;
    this.#start.hidden = !shown || this.#open !== null;
    this.#confirm.hidden = !shown || this.#open === null;
    this.#status.hidden = !shown;
  }

  async #submit(): Promise<void> {
    const open = this.#open;
    if (!open || this.#sending || this.#confirm.hidden) return;
    const { slot, variant } = open.choice;
    if (open.stale || !this.#stillShown(open)) {
      this.#close(true);
      this.#status.textContent = withdrawn(open);
      return;
    }
    this.#sending = true;
    this.#send.disabled = true;
    this.#cancel.disabled = true;
    this.#status.textContent = "Sending…";
    let message: string;
    let keepOpen = false;
    try {
      await this.#options.send(open.choice, this.#note.value, open.pageUrl);
      // The agent applies a choice only while no other one waits for the slot, which the bar cannot know (an earlier
      // send, stored or unclear, may still wait), so the message promises nothing and every notice stays.
      message = sentMessage(slot, variant);
    } catch (error) {
      if (error instanceof DaemonRequestError && error.mayBeStored) {
        // No clear answer: the daemon may have filed it, and a second one would be a second instruction.
        message = "";
        this.#addUncertain(open.pageUrl, open.fragment, slot, variant);
      } else {
        message = `Your choice of ${variant} for ${slot} was not sent: ${(error as Error).message}`;
        keepOpen = true;
      }
    }
    this.#sending = false;
    this.#send.disabled = false;
    this.#cancel.disabled = false;
    // A refusal keeps the confirmation to try again, unless the panel has shown another page, slot or set of variants
    // meanwhile.
    if (!keepOpen || open.stale || !this.#stillShown(open)) this.#close(true);
    this.#status.textContent = message;
  }

  /** Lists the notice of a choice that may already be stored, after any earlier ones. */
  #addUncertain(pageUrl: string | null, fragment: string, slot: string, winner: string): void {
    const dismiss = h("button", {
      type: "button", "data-role": "choose-uncertain-dismiss", "aria-label": `Dismiss the notice about ${winner} for ${slot}`,
    }, "Dismiss");
    const element = h("div", { class: "choose-uncertain-item", "data-role": "choose-uncertain-item", "data-slot": slot },
      h("p", { class: "choose-question", "data-role": "choose-uncertain-text" }, `Your choice of ${winner} for ${slot} may `
        + "already be stored: the daemon gave no clear answer. Check the inbox before choosing again."),
      dismiss);
    const entry: Uncertain = { pageUrl, fragment, slot, winner, element, dismiss };
    dismiss.addEventListener("click", () => this.#removeUncertain((other) => other === entry, entry));
    this.#uncertain.push(entry);
    this.#uncertainRegion.append(element);
    this.#layout();
  }

  /**
   * Removes the notices `remove` picks, leaving the others. When the notice `pressed` was dismissed, or a removed
   * Dismiss had focus, focus goes to the next notice's Dismiss, else the previous one's, else the start button when shown.
   */
  #removeUncertain(remove: (entry: Uncertain) => boolean, pressed?: Uncertain): void {
    const before = this.#uncertain;
    const focused = pressed ? before.indexOf(pressed) : before.findIndex((entry) => entry.dismiss.matches(":focus"));
    const moveFocus = pressed !== undefined || (focused >= 0 && remove(before[focused]!));
    this.#uncertain = before.filter((entry) => !remove(entry));
    for (const entry of before) if (remove(entry)) entry.element.remove();
    this.#layout();
    if (!moveFocus) return;
    const from = focused >= 0 ? focused : before.length;
    const next = before.slice(from + 1).find((entry) => this.#uncertain.includes(entry))
      ?? before.slice(0, from).reverse().find((entry) => this.#uncertain.includes(entry));
    if (next) next.dismiss.focus();
    else if (!this.#start.hidden) this.#start.focus();
  }
}

/** What the bar says when it withdraws a confirmation before anything was sent. */
function withdrawn(open: Confirmation): string {
  return `The page changed since you chose ${open.choice.variant} for ${open.choice.slot}; nothing was sent. Choose again.`;
}
