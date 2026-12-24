import { MAX_COMMENT_LENGTH } from "./composer.js";
import { h } from "./dom.js";
import { draftEvidenceText, EVIDENCE_COUNT_REFRESH_MS, type DraftEvidenceView } from "./evidence/view.js";
import { formatLabel, labelTooltip, type TargetLabel } from "./pick/target.js";

/** A comment waiting in the tray, as the tray shows it. */
export interface DraftView {
  readonly id: string;
  readonly label: TargetLabel;
  readonly text: string;
  /** `sent` drafts have left the tray; `failed` ones stay with the reason. */
  readonly state: "draft" | "sending" | "failed";
  readonly error: string | null;
  /** Its evidence attachment, or `null` once removed (or when it was made without one). */
  readonly evidence: DraftEvidenceView | null;
  /** It was restored after a reload and its element is not on this page; it can still be sent. */
  readonly elementMissing: boolean;
}

export interface DraftTrayOptions {
  /** Send all was pressed. */
  readonly onSendAll: () => void;
  readonly onRemove: (id: string) => void;
  /** A draft's evidence attachment was removed: the draft is sent without it. */
  readonly onRemoveEvidence: (id: string) => void;
  /** How many evidence events the last 30 seconds hold, shown on drafts whose window opens at Send all. */
  readonly recentEvidence: () => number;
  /** An edit is about to be saved: takes over what another tab did first, which may move the editor to another draft. */
  readonly onBeforeEdit: () => void;
  /** A draft's text was edited and saved (never blank). */
  readonly onEdit: (id: string, text: string) => void;
  /** The pointer or focus is on a draft (outline its element), or left the list (`null`). */
  readonly onHighlight: (id: string | null) => void;
  /** "Use with your agent" was pressed. */
  readonly onAgentHelp: () => void;
}

/**
 * The draft tray: comments picked and written but kept in the browser until Send all posts them together as one batch.
 * Each draft can be edited or removed first, and shows its evidence, which can be removed too.
 */
export class DraftTray {
  readonly element: HTMLElement;
  readonly #options: DraftTrayOptions;
  readonly #list = h("ol", { class: "drafts", "aria-label": "Drafts", "data-role": "drafts" });
  readonly #empty = h("p", { class: "muted empty", "data-role": "drafts-empty" },
    "No drafts. Press Comment, pick an element and choose Add draft. Drafts survive a page reload: they stay in this browser until you send them, for up to 7 days.");
  readonly #error = h("p", { class: "composer-error", role: "alert", "data-role": "drafts-error", hidden: true });
  readonly #sendAll = h("button", { type: "button", class: "primary", "data-role": "drafts-send" }, "Send all");
  readonly #footer = h("div", { class: "drafts-footer", hidden: true }, h("div", { class: "composer-actions" }, h("span", { class: "spacer" }), this.#sendAll));
  /** How to get the comments into a coding agent; shown under the drafts, and most of all when the tray is empty. */
  readonly #agentHelp = h("button", { type: "button", class: "link agent-link", "data-role": "agent-help" }, "Use with your agent");
  readonly #agentHint = h("p", { class: "agent-hint muted" },
    "Sent comments go to your coding agent through the iterbar MCP server. ", this.#agentHelp);
  #drafts: readonly DraftView[] = [];
  #busy = false;
  /**
   * The open editor: its draft, that draft's text when it opened (`base`), what it holds now, and whether the draft
   * only exists to keep this edit (`kept`), so cancelling the edit removes it.
   */
  #editing: { id: string; base: string; value: string; focus: boolean; kept: boolean } | null = null;
  #evidenceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: DraftTrayOptions) {
    this.#options = options;
    this.element = h("section", { class: "section", "data-section": "drafts", "aria-labelledby": "iterbar-drafts-title" },
      h("h2", { class: "sr-only", id: "iterbar-drafts-title" }, "Drafts"), this.#empty, this.#list, this.#error, this.#footer, this.#agentHint);
    this.#sendAll.addEventListener("click", () => this.#options.onSendAll());
    this.#agentHelp.addEventListener("click", () => this.#options.onAgentHelp());
    this.#list.addEventListener("pointerleave", () => this.#options.onHighlight(null));
    this.#list.addEventListener("focusout", (event) => {
      if (!this.#list.contains(event.relatedTarget as Node | null)) this.#options.onHighlight(null);
    });
  }

  /** Shows `drafts`; while `busy` (sending) nothing can be edited or removed. */
  render(drafts: readonly DraftView[], busy: boolean, error: string | null): void {
    this.#drafts = drafts;
    this.#busy = busy;
    const editing = this.#editing;
    const edited = drafts.find((draft) => draft.id === editing?.id);
    if (!edited) this.#editing = null;
    // Another tab changed the draft: an editor not typed in follows it.
    else if (editing && editing.value === editing.base) editing.value = editing.base = edited.text;
    const focusedId = (this.element.getRootNode() as ShadowRoot).activeElement?.closest?.("[data-draft-id]")?.getAttribute("data-draft-id");
    const focusedRole = (this.element.getRootNode() as ShadowRoot).activeElement?.getAttribute?.("data-role");
    this.#list.replaceChildren(...drafts.map((draft, index) => this.#row(draft, index)));
    this.#empty.hidden = drafts.length > 0;
    this.#footer.hidden = drafts.length === 0;
    this.#sendAll.disabled = busy || drafts.length === 0 || this.#editing !== null;
    const label = drafts.length === 1 ? "Send 1 comment" : `Send all ${drafts.length}`;
    this.#sendAll.textContent = busy ? "Sending…" : label;
    this.#error.textContent = error ?? "";
    this.#error.hidden = !error;
    this.refreshEvidence();
    // Re-rendering replaces the rows; focus goes back to the same control of the same draft.
    if (focusedId && focusedRole) {
      this.#list.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(focusedId)}"] [data-role="${CSS.escape(focusedRole)}"]`)?.focus();
    }
  }

  /**
   * Brings each shown draft's evidence, and whether its element is missing, up to date in place, with `drafts` when
   * given (those changed, the rest as rendered), so an open draft editor is never replaced: its lines, and its Remove
   * evidence button, which goes once the evidence has (focus on it moves to the same draft's Remove). While a draft's
   * evidence window is not open yet, its count of recent events keeps being refreshed, as long as the tray is in the
   * document.
   */
  refreshEvidence(drafts?: readonly DraftView[]): void {
    if (drafts) {
      const byId = new Map(drafts.map((draft) => [draft.id, draft]));
      this.#drafts = this.#drafts.map((draft) => byId.get(draft.id) ?? draft);
    }
    const recent = this.#drafts.some((draft) => draft.evidence?.state === "pending") ? this.#options.recentEvidence() : 0;
    for (const draft of this.#drafts) {
      const row = this.#list.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(draft.id)}"]`);
      const missing = row?.querySelector<HTMLElement>("[data-role=draft-missing]");
      if (missing) missing.hidden = !draft.elementMissing;
      const line = row?.querySelector<HTMLElement>("[data-role=draft-evidence]");
      if (line) line.textContent = draftEvidenceText(draft.evidence, recent);
      const removeEvidence = draft.evidence ? null : row?.querySelector<HTMLElement>("[data-role=draft-evidence-remove]");
      if (removeEvidence) {
        const focused = (this.element.getRootNode() as Document | ShadowRoot).activeElement === removeEvidence;
        removeEvidence.remove();
        if (focused) row!.querySelector<HTMLElement>("[data-role=draft-remove]")?.focus();
      }
    }
    const live = this.element.isConnected && this.#drafts.some((draft) => draft.evidence?.state === "pending");
    if (live) {
      this.#evidenceTimer ??= setInterval(() => this.refreshEvidence(), EVIDENCE_COUNT_REFRESH_MS);
    } else if (this.#evidenceTimer !== null) {
      clearInterval(this.#evidenceTimer);
      this.#evidenceTimer = null;
    }
  }

  /** Scrolls to a pinned draft, marks it briefly and optionally focuses its Edit button. */
  reveal(id: string, moveFocus = true): boolean {
    const row = this.#list.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(id)}"]`);
    if (!row) return false;
    row.scrollIntoView({ block: "nearest" });
    row.toggleAttribute("data-revealed", true);
    setTimeout(() => row.removeAttribute("data-revealed"), 1600);
    if (moveFocus) row.querySelector<HTMLElement>("[data-role=draft-edit]")?.focus({ preventScroll: true });
    this.#options.onHighlight(id);
    return true;
  }

  /** The open editor's draft and text, when the user has changed it to something that can be kept. */
  get unsavedEdit(): { readonly id: string; readonly text: string } | null {
    const editing = this.#editing;
    return editing && editing.value !== editing.base && editing.value.trim().length > 0 ? { id: editing.id, text: editing.value } : null;
  }

  /** The open editor goes on with the draft `id`, made to keep its text. */
  moveEdit(id: string): void {
    if (!this.#editing) return;
    const { value } = this.#editing;
    const focus = (this.element.getRootNode() as ShadowRoot).activeElement?.getAttribute("data-role") === "draft-text";
    this.#editing = { id, base: value, value, focus, kept: true };
  }

  /** Another tab changed the draft `id`: cancelling its edit here no longer removes it. */
  releaseEdit(id: string): void {
    if (this.#editing?.id === id) this.#editing.kept = false;
  }

  /** Cancels the edit if Escape started on one of the active editor's controls. */
  cancelEditFrom(target: EventTarget | undefined): boolean {
    const editing = this.#editing;
    if (!editing || !(target instanceof Element) || !this.element.contains(target) ||
      !target.closest("[data-role=draft-text], [data-role=draft-cancel], [data-role=draft-save]")) return false;
    this.#stopEditing(editing.id);
    return true;
  }

  /** Leaves the edit without saving; focus goes back to the draft's Edit button. */
  #stopEditing(id: string): void {
    const kept = this.#editing?.kept;
    this.#editing = null;
    if (kept) {
      this.#options.onRemove(id);
      return;
    }
    this.render(this.#drafts, this.#busy, this.#error.hidden ? null : this.#error.textContent);
    this.#list.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(id)}"] [data-role=draft-edit]`)?.focus();
  }

  #row(draft: DraftView, index: number): HTMLLIElement {
    const label = h("p", { class: "draft-target", title: labelTooltip(draft.label) }, formatLabel(draft.label));
    const editing = this.#editing?.id === draft.id ? this.#editing : null;
    const row = h("li", { class: "draft", "data-draft-id": draft.id, "data-state": draft.state },
      h("span", { class: "draft-index", "aria-hidden": "true" }, String(index + 1)));
    const body = h("div", { class: "draft-body" }, label,
      // Shown by refreshEvidence, which keeps it up to date.
      h("p", { class: "draft-missing", "data-role": "draft-missing", hidden: true }, "Element not found on this page"));
    if (editing) {
      const area = h("textarea", {
        class: "composer-text", "data-role": "draft-text", rows: "3", maxlength: String(MAX_COMMENT_LENGTH),
        "aria-label": `Edit draft ${index + 1}`,
      });
      area.value = editing.value;
      const save = h("button", { type: "button", class: "primary", "data-role": "draft-save" }, "Save");
      const cancel = h("button", { type: "button", "data-role": "draft-cancel" }, "Cancel");
      const renderSave = () => {
        save.disabled = area.value.trim().length === 0;
      };
      renderSave();
      area.addEventListener("input", () => {
        editing.value = area.value;
        renderSave();
      });
      const commit = () => {
        if (area.value.trim().length === 0) return;
        editing.value = area.value;
        this.#options.onBeforeEdit();
        const current = this.#editing;
        if (!current) return;
        this.#editing = null;
        this.#options.onEdit(current.id, current.value);
      };
      area.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          commit();
        }
      });
      body.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        this.#stopEditing(draft.id);
      });
      save.addEventListener("click", commit);
      cancel.addEventListener("click", () => this.#stopEditing(draft.id));
      body.append(area, h("div", { class: "composer-actions" }, h("span", { class: "spacer" }), cancel, save));
      // Focus moves into the editor when editing starts, never on a later re-render (a new draft, a send).
      if (editing.focus) {
        editing.focus = false;
        queueMicrotask(() => {
          if (area.isConnected) area.focus();
        });
      }
    } else {
      body.append(h("p", { class: "draft-text" }, draft.text));
      const attached = draft.evidence !== null;
      // Its text is set by refreshEvidence, which keeps it up to date.
      body.append(h("p", { class: "draft-evidence muted", "data-role": "draft-evidence" }));
      if (draft.error) body.append(h("p", { class: "composer-error" }, draft.error));
      // One draft is edited at a time, so unsaved text in another is never dropped.
      const edit = h("button", {
        type: "button", "data-role": "draft-edit", "aria-label": `Edit draft ${index + 1}`, disabled: this.#busy || this.#editing !== null,
      }, "Edit");
      const remove = h("button", { type: "button", "data-role": "draft-remove", "aria-label": `Remove draft ${index + 1}`, disabled: this.#busy }, "Remove");
      edit.addEventListener("click", () => {
        this.#editing = { id: draft.id, base: draft.text, value: draft.text, focus: true, kept: false };
        this.render(this.#drafts, this.#busy, this.#error.hidden ? null : this.#error.textContent);
      });
      remove.addEventListener("click", () => this.#options.onRemove(draft.id));
      const removeEvidence = attached
        ? h("button", {
          type: "button", "data-role": "draft-evidence-remove", "aria-label": `Remove evidence from draft ${index + 1}`, disabled: this.#busy,
        }, "Remove evidence")
        : null;
      removeEvidence?.addEventListener("click", () => this.#options.onRemoveEvidence(draft.id));
      body.append(h("div", { class: "draft-actions" }, edit, remove, removeEvidence));
    }
    row.append(body);
    row.addEventListener("pointerenter", () => this.#options.onHighlight(draft.id));
    row.addEventListener("focusin", () => this.#options.onHighlight(draft.id));
    return row;
  }
}
