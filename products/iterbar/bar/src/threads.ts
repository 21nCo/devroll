import { handledInBar, type Feedback, type FeedbackStatus } from "@iterbar/core";
import { agentProgress, STATUS_LABELS } from "./agent-progress.js";
import { MAX_COMMENT_LENGTH } from "./composer.js";
import { h } from "./dom.js";
import { threadEvidenceText } from "./evidence/view.js";
import { icon, type IconName } from "./icons.js";
import { formatLabel, labelTarget, labelTooltip } from "@devroll/capture";
import { agentReplied, askState, isBarAgentReply, otherAgentClaim, otherAgentNote, type AskState } from "./agent.js";
import type { InboxFilter } from "./position.js";
import { ThreadsState } from "./threads-state.js";

/** Most threads the bar keeps at once, newest first; older ones are counted but not listed. */
export const MAX_SHOWN_THREADS = 500;

/** Threads listed per page; "Show more" adds another page. */
export const THREADS_PAGE_SIZE = 25;

/** How long a delete can be undone before the bar asks the daemon to delete. */
export const DELETE_UNDO_MS = 6000;

function summaryText(feedback: Feedback): string {
  if (feedback.kind === "choose_variant") {
    const choice = `Chose ${feedback.choice.slot}: ${feedback.choice.variant}`;
    return feedback.text.trim() ? `${choice}. ${feedback.text}` : choice;
  }
  return feedback.text;
}

/** The inbox filter a status falls under; "all" lists every filter but "archived". */
export function filterOf(status: FeedbackStatus): Exclude<InboxFilter, "all"> {
  if (status === "working") return "progress";
  if (status === "done" || status === "resolved") return "done";
  if (status === "archived") return "archived";
  return "open";
}

function inFilter(status: FeedbackStatus, filter: InboxFilter): boolean {
  const own = filterOf(status);
  return filter === "all" ? own !== "archived" : own === filter;
}

const FILTER_LABELS: Readonly<Record<InboxFilter, string>> = {
  all: "All", open: "Open", progress: "In progress", done: "Done", archived: "Archived",
};

const FILTERS: readonly InboxFilter[] = ["all", "open", "progress", "done", "archived"];

/** What the inbox can do to threads, one at a time or to a selection. */
export type ThreadAction = "done" | "reopen" | "archive" | "delete";

const ACTIONS: readonly ThreadAction[] = ["done", "reopen", "archive", "delete"];

const ACTION_LABELS: Readonly<Record<ThreadAction, string>> = {
  done: "Mark done", reopen: "Reopen", archive: "Archive", delete: "Delete",
};

const ACTION_ICONS: Readonly<Record<ThreadAction, IconName>> = {
  done: "check", reopen: "reopen", archive: "archive", delete: "trash",
};

/** The status a status action sets. */
export const ACTION_STATUS: Readonly<Record<Exclude<ThreadAction, "delete">, FeedbackStatus>> = {
  done: "done", reopen: "open", archive: "archived",
};

/** Whether `action` changes a thread with `status`; an action that would change nothing is not offered. */
export function actionApplies(action: ThreadAction, status: FeedbackStatus): boolean {
  switch (action) {
    case "done": return status !== "done" && status !== "resolved";
    case "reopen": return status === "done" || status === "resolved" || status === "archived";
    case "archive": return status !== "archived";
    case "delete": return true;
  }
}

function pagePath(pageUrl: string): string {
  try {
    const url = new URL(pageUrl);
    return `${url.pathname}${url.search}`;
  } catch {
    return pageUrl;
  }
}

function replyAuthor(reply: Feedback["replies"][number]): string {
  if (reply.author.kind !== "agent") return "You";
  return reply.author.name ? `Agent (${reply.author.name})` : "Agent";
}

/** The inbox is plain text. Keep the original for matching the copy in chat. */
export function replyText(reply: Feedback["replies"][number]): string {
  return isBarAgentReply(reply) ? reply.text.replace(/(?<!`)`([^`\n]+)`(?!`)/g, "$1") : reply.text;
}

function replyCount(feedback: Feedback): string {
  const count = feedback.replies.length;
  return count === 1 ? "1 reply" : `${count} replies`;
}

/** Starts the inbox's error for a reply that failed after its box left view. */
const REPLY_ERROR_PREFIX = "Your reply: ";

/** Whether a thread takes a reply from the inbox: only while the agent is waiting on the user's answer. */
export function acceptsReply(status: FeedbackStatus): boolean {
  return status === "needs-info";
}

/** What the inbox says for an item that waits on the user because the built-in agent finished a turn. */
export const AGENT_REPLIED_LABEL = "Agent replied";

/**
 * The words of a thread's status badge. A built-in answer waiting on the user reads "Agent replied".
 */
export function statusLabel(feedback: Pick<Feedback, "status" | "replies">): string {
  return agentReplied(feedback) ? AGENT_REPLIED_LABEL : STATUS_LABELS[feedback.status];
}

/** The built-in agent, as a thread row uses it. Absent where the bar has none. */
export interface ThreadAgent {
  /** Whether the rows offer the agent: not with a daemon that runs none. */
  available(): boolean;
  /** Whether a chat can be made now: the agent's part of the bar is loaded. */
  ready(): boolean;
  /** The chat of a feedback item's thread with the built-in agent, made on first use. */
  chat(feedback: Feedback): HTMLElement;
  /** Whether a reply is the copy of an answer the chat already shows. */
  answered(feedbackId: string, reply: Feedback["replies"][number]): boolean;
  /** Why the built-in agent cannot be used, or `null`. */
  problem(): string | null;
  /** Hands the item to the built-in agent, so no other agent takes it, or gives it back. */
  hand(feedbackId: string, on: boolean): Promise<unknown>;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One thread: a selection checkbox and a `<details>`, updated in place so its open state and focus survive updates. */
class ThreadItem {
  readonly element: HTMLLIElement;
  readonly checkbox: HTMLInputElement;
  readonly #badge = h("span", { class: "badge" });
  readonly #summary = h("span", { class: "thread-text" });
  readonly #count = h("span", { class: "thread-count" });
  readonly #delivery = h("span", { class: "thread-delivery muted", hidden: true });
  readonly #content = h("div", { class: "thread-content" });
  readonly #actions = h("div", { class: "thread-actions", role: "group", "aria-label": "Thread actions" });
  readonly #onAction: (action: ThreadAction, id: string) => void;
  readonly #onReply: ((id: string, text: string) => Promise<void>) | undefined;
  readonly #replyText = h("textarea", {
    class: "composer-text", "data-role": "reply-text", rows: "2", maxlength: String(MAX_COMMENT_LENGTH),
    "aria-label": "Reply to the agent", placeholder: "Answer the agent",
  });
  readonly #replySend = h("button", {
    type: "button", class: "primary", "data-role": "reply-send", disabled: true, title: "Send this reply (Ctrl/⌘+Enter)",
  }, "Reply");
  readonly #replyError = h("p", { class: "composer-error", role: "alert", "data-role": "reply-error", hidden: true });
  readonly #reply = h("div", { class: "thread-reply", "data-role": "thread-reply", hidden: true },
    this.#replyText, this.#replyError, h("div", { class: "composer-actions" }, h("span", { class: "spacer" }), this.#replySend));
  readonly #agent: ThreadAgent | undefined;
  /** Sends what the user writes in this thread to the built-in agent instead of leaving it for an agent that waits. */
  readonly #ask = h("button", {
    type: "button", class: "icon action ask-agent", "data-role": "ask-agent", "aria-pressed": "false",
    "data-tip": "Ask agent", "data-tip-detail": "Chat here with Claude Code or Codex on your machine, about this comment",
  }, icon("agent"), h("span", {}, "Ask agent"));
  readonly #agentNote = h("p", { class: "muted agent-note", "data-role": "agent-note", hidden: true });
  readonly #agentHost = h("div", { class: "thread-agent", "data-role": "thread-agent", hidden: true });
  /** The user's choice for this row, until the item says the same; `null` follows whether the item is handed to the agent. */
  #asking: boolean | null = null;
  /** Why the last hand-over failed, shown under the row until the next try. */
  #handError: string | null = null;
  #agentShown = "";
  #supportsDelivery = false;
  #feedback: Feedback;
  #replying = false;
  #rendered = "";
  readonly id: string;
  status: FeedbackStatus = "open";

  constructor(
    feedback: Feedback, supportsDelivery: boolean, onAction: (action: ThreadAction, id: string) => void, onReply?: (id: string, text: string) => Promise<void>,
    agent?: ThreadAgent,
  ) {
    this.id = feedback.id;
    this.#feedback = feedback;
    this.#onAction = onAction;
    this.#onReply = onReply;
    this.#agent = agent;
    this.#ask.addEventListener("click", () => {
      const on = !this.asking;
      this.#asking = on;
      this.#handError = null;
      this.syncAgent();
      if (on) (this.#agentHost.firstElementChild as (HTMLElement & { focusComposer?: () => void }) | null)?.focusComposer?.();
      // The daemon keeps other agents off the item from here on, or lets them have it again.
      this.#agent?.hand(this.id, on).catch((error: unknown) => {
        if (this.#asking !== on) return;
        this.#asking = null;
        this.#handError = `"Ask agent" could not be turned ${on ? "on" : "off"}: ${error instanceof Error ? error.message : String(error)}`;
        this.syncAgent();
      });
    });
    this.#replyText.addEventListener("input", () => this.#renderReply());
    this.#replyText.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
      event.preventDefault();
      void this.#submitReply();
    });
    this.#replySend.addEventListener("click", () => void this.#submitReply());
    this.checkbox = h("input", { type: "checkbox", class: "thread-check", "data-role": "thread-select" });
    this.element = h("li", { class: "thread", "data-feedback-id": feedback.id },
      h("label", { class: "thread-gutter" }, this.checkbox),
      h("details", {},
        h("summary", {}, h("span", { class: "thread-head" }, this.#badge, this.#count), this.#summary, this.#delivery),
        h("div", { class: "thread-body" }, this.#content, this.#reply, this.#agentHost, this.#agentNote, this.#actions,
          // Last in the row, so the keys reach the thread's own actions as before.
          h("div", { class: "thread-ask" }, this.#ask))));
    this.#ask.parentElement?.toggleAttribute("hidden", !agent?.available());
    // The chat is made when the row is first opened with the agent on, not for every listed thread.
    this.element.querySelector("details")?.addEventListener("toggle", () => this.syncAgent());
    this.update(feedback, supportsDelivery);
  }

  /** Whether this thread's messages go to the built-in agent. */
  get asking(): boolean {
    return this.#askState().asking;
  }

  #askState(): AskState {
    const agent = this.#agent?.available() ? this.#agent : undefined;
    const claim = agent ? otherAgentClaim(this.#feedback) : null;
    return askState({
      choice: agent ? this.#asking : false,
      handed: agent !== undefined && handledInBar(this.#feedback),
      open: this.element.querySelector("details")?.open === true,
      problem: agent?.problem() ?? null,
      ready: agent?.ready() ?? false,
      acceptsReply: this.#onReply !== undefined && acceptsReply(this.status),
      claimed: claim ? otherAgentNote(claim) : null,
    });
  }

  /**
   * Brings the row in line with the built-in agent: its chat while the thread asks it (in place of the reply box),
   * and the replies without the answers the chat shows. Cheap when nothing changed, as it runs on every agent event.
   */
  syncAgent(): void {
    const agent = this.#agent;
    if (!agent) return;
    const available = agent.available();
    const { asking, chat: mount, note: state, blocked } = this.#askState();
    const note = state ?? this.#handError;
    const hidden = asking ? this.#feedback.replies.filter((reply) => agent.answered(this.id, reply)).length : 0;
    const shown = `${available}|${asking}|${mount}|${note ?? ""}|${hidden}|${blocked}`;
    if (shown === this.#agentShown) return;
    this.#agentShown = shown;
    this.#ask.parentElement?.toggleAttribute("hidden", !available);
    this.#ask.setAttribute("aria-pressed", String(asking));
    this.#ask.disabled = blocked;
    this.element.toggleAttribute("data-asking", asking);
    this.#agentNote.hidden = note === null || !available;
    this.#agentNote.textContent = note ?? "";
    this.#agentHost.hidden = !mount;
    if (mount) {
      const chat = agent.chat(this.#feedback);
      if (chat.parentElement !== this.#agentHost) this.#agentHost.replaceChildren(chat);
    }
    this.#rendered = "";
    this.update(this.#feedback, this.#supportsDelivery);
  }

  refreshProgress(feedback: Feedback, supportsDelivery: boolean, now: number): void {
    this.#supportsDelivery = supportsDelivery;
    const progress = agentProgress(feedback, supportsDelivery, now);
    const label = agentReplied(feedback) ? AGENT_REPLIED_LABEL : progress?.label ?? statusLabel(feedback);
    const detail = progress?.detail ?? "";
    if (this.#badge.textContent !== label) this.#badge.textContent = label;
    if (this.#delivery.hidden !== !progress) this.#delivery.hidden = !progress;
    if (this.#delivery.textContent !== detail) this.#delivery.textContent = detail;
  }

  update(feedback: Feedback, supportsDelivery: boolean): void {
    this.refreshProgress(feedback, supportsDelivery, Date.now());
    const rendered = JSON.stringify(feedback);
    if (rendered === this.#rendered) return;
    this.#rendered = rendered;
    this.#feedback = feedback;
    this.status = feedback.status;
    this.element.dataset.status = feedback.status;
    this.#badge.dataset.status = feedback.status;
    this.#badge.toggleAttribute("data-agent-replied", agentReplied(feedback));
    // The item now says what the user chose, so the row follows the item again (another tab may change it).
    if (this.#asking !== null && handledInBar(feedback) === this.#asking) this.#asking = null;
    const { asking, reply } = this.#askState();
    this.#showReply(reply);
    const replies = asking && this.#agent ? feedback.replies.filter((reply) => !this.#agent?.answered(this.id, reply)) : feedback.replies;
    const summary = summaryText(feedback);
    this.#summary.textContent = summary;
    this.checkbox.setAttribute("aria-label", `Select: ${summary.slice(0, 80)}`);
    this.#count.textContent = replyCount(feedback);
    const label = labelTarget(feedback.target);
    const page = pagePath(feedback.pageUrl);
    const meta = [label ? formatLabel(label) : "", page !== "/" ? `Page ${page}` : "", threadEvidenceText(feedback) ?? ""]
      .filter(Boolean).join(" · ");
    this.#content.replaceChildren(
      ...(meta ? [h("p", { class: "thread-meta muted", title: label ? labelTooltip(label) : "" }, meta)] : []),
      ...(replies.length === 0 && asking ? [] : [replies.length
        ? h("ol", { class: "replies", "aria-label": "Replies" }, ...replies.map((reply) => h("li", { class: "reply", "data-author": reply.author.kind },
          h("span", { class: "reply-author" }, replyAuthor(reply)),
          h("p", { class: "reply-text" }, replyText(reply)))))
        : h("p", { class: "muted" }, "No replies yet.")]),
    );
    // A reply the chat now shows, or one it no longer hides, changes what the row lists; so does who has the item.
    if (this.#agent) queueMicrotask(() => this.syncAgent());
    // The actions are rebuilt only when they change (a reply leaves them as they are, so focus and the next Enter stay
    // on the same action). When they change, focus stays on the same action if it remains, or moves to the first.
    const actions = ACTIONS.filter((action) => actionApplies(action, feedback.status));
    if (this.#actions.dataset.actions === actions.join(" ")) return;
    this.#actions.dataset.actions = actions.join(" ");
    const root = this.element.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    const focused = active !== null && this.#actions.contains(active) ? (active as HTMLElement).dataset.action ?? null : null;
    this.#actions.replaceChildren(...actions.map((action) => {
      const button = h("button", {
        type: "button", class: `icon action${action === "delete" ? " danger" : ""}`, "data-action": action,
        "data-tip": ACTION_LABELS[action],
      }, icon(ACTION_ICONS[action]), h("span", {}, ACTION_LABELS[action]));
      button.addEventListener("click", () => this.#onAction(action, this.id));
      return button;
    }));
    if (focused !== null) {
      (this.#actions.querySelector<HTMLButtonElement>(`[data-action="${focused}"]`) ?? this.#actions.querySelector("button"))?.focus();
    }
  }

  /** Shows or hides the reply box; focus in a box that hides moves to the thread's summary, so it stays on the row. */
  #showReply(show: boolean): void {
    if (this.#reply.hidden === !show) return;
    const root = this.element.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    const hadFocus = active !== null && this.#reply.contains(active);
    this.#reply.hidden = !show;
    // An error belongs to the send it came from: a box shown again starts without one.
    this.#replyError.hidden = true;
    if (!show && hadFocus) this.element.querySelector<HTMLElement>("summary")?.focus();
    this.#renderReply();
  }

  /** Whether the reply box is in view (its thread listed and opened): an error from a send can be shown in it rather than in the inbox. */
  get replyShown(): boolean {
    return !this.#reply.hidden && this.element.isConnected && this.element.querySelector("details")?.open === true;
  }

  #renderReply(): void {
    this.#replyText.readOnly = this.#replying;
    this.#replySend.disabled = this.#replying || this.#replyText.value.trim().length === 0;
    this.element.toggleAttribute("data-replying", this.#replying);
  }

  /** Sends the typed reply; blank text is never sent. The box keeps the text and shows why when the send failed. */
  async #submitReply(): Promise<void> {
    const text = this.#replyText.value.trim();
    const onReply = this.#onReply;
    if (!onReply || this.#replying || this.#reply.hidden || text.length === 0) return;
    this.#replying = true;
    this.#replyError.hidden = true;
    // The Reply button is disabled while the reply is sent (and stays so once the box is emptied): focus on it moves to
    // the text, so it stays in the box and goes to the summary if the box hides meanwhile.
    const root = this.element.getRootNode();
    if ((root instanceof ShadowRoot ? root.activeElement : document.activeElement) === this.#replySend) this.#replyText.focus();
    this.#renderReply();
    try {
      await onReply(this.id, text);
      this.#replyText.value = "";
    } catch (error) {
      // A box hidden meanwhile (the thread left needs-info, or went) cannot show it: the inbox does instead.
      if (this.replyShown) {
        this.#replyError.textContent = (error as Error).message;
        this.#replyError.hidden = false;
      }
    } finally {
      this.#replying = false;
      this.#renderReply();
    }
  }

  set selected(value: boolean) {
    this.checkbox.checked = value;
    this.element.toggleAttribute("data-selected", value);
  }
}

export interface ThreadsPanelOptions {
  /** After every render (the toolbar shows the open count). */
  readonly onChange?: () => void;
  /** The user picked a filter, to be remembered. */
  readonly onFilter?: (filter: InboxFilter) => void;
  /** Sets `status` on every thread in `ids`; rejects with a message for the user when any failed. */
  readonly onStatus?: (ids: readonly string[], status: FeedbackStatus) => Promise<void>;
  /** Posts the user's reply `text` on thread `id` (shown only while it needs info); rejects with a message for the user. */
  readonly onReply?: (id: string, text: string) => Promise<void>;
  /** Deletes the threads in `ids` for good, once their undo has run out; rejects with a message when any failed. */
  readonly onDelete?: (ids: readonly string[]) => Promise<{ readonly failed: readonly string[]; readonly message: string | null }>;
  /** Says `text` to screen readers. */
  readonly announce?: (text: string) => void;
  /** A delete left room among the kept threads for older ones the bar knows of: a fresh listing brings them in. */
  readonly onNeedListing?: () => void;
  /** The built-in agent each thread can ask; without it the rows are as before. */
  readonly agent?: ThreadAgent;
}

/** A drag that selects the threads it passes over, from the row it started on. */
interface DragSelect {
  readonly pointerId: number;
  readonly anchor: string;
  /** The selection before the drag, which the dragged range is added to. */
  readonly base: ReadonlySet<string>;
  active: boolean;
}

/**
 * The inbox: feedback threads, newest first, kept current from daemon listings and events. Filter pills (with their
 * counts) choose what is listed, a page at a time. Threads can be selected (checkbox, shift-click for a range,
 * Ctrl/Cmd-click, or dragging across rows) and then marked done, reopened, archived or deleted together; each thread
 * offers the same actions when opened. A delete waits {@link DELETE_UNDO_MS} with an Undo before it is sent.
 */
export class ThreadsPanel {
  readonly element: HTMLElement;
  readonly #state = new ThreadsState(MAX_SHOWN_THREADS);
  readonly #rows = new Map<string, ThreadItem>();
  readonly #filters = h("div", { class: "filters", role: "group", "aria-label": "Show threads", "data-role": "inbox-filters" });
  readonly #filterButtons = new Map<InboxFilter, HTMLButtonElement>();
  readonly #selectAll = h("input", { type: "checkbox", class: "thread-check", "data-role": "select-all", "aria-label": "Select every listed thread" });
  readonly #bulkText = h("span", { class: "bulk-text", "data-role": "inbox-count", "aria-live": "polite" });
  readonly #bulkActions = h("div", { class: "bulk-actions", role: "group", "aria-label": "Selected threads", "data-role": "bulk-actions", hidden: true });
  readonly #bulkButtons = new Map<ThreadAction, HTMLButtonElement>();
  readonly #clearSelection = h("button", {
    type: "button", class: "icon", "data-role": "clear-selection", "aria-label": "Clear selection", "data-tip": "Clear selection", "data-tip-keys": "Esc",
  }, icon("close"));
  readonly #error = h("p", { class: "inbox-error", role: "alert", "data-role": "inbox-error", hidden: true });
  readonly #undo = h("div", { class: "undo", role: "status", "data-role": "undo", hidden: true });
  readonly #list = h("ol", { class: "threads", "aria-label": "Feedback threads" });
  readonly #scroller = h("div", { class: "threads-scroller", "data-role": "threads-scroller" });
  readonly #empty = h("p", { class: "muted empty", "data-role": "threads-empty" }, "No feedback yet. Press Comment and pick an element to comment on it.");
  readonly #filteredEmpty = h("p", { class: "muted empty", "data-role": "threads-filtered-empty", hidden: true });
  readonly #moreButton = h("button", { type: "button", class: "more", "data-role": "threads-more", hidden: true });
  readonly #older = h("p", { class: "muted older", "data-role": "threads-older", hidden: true });
  readonly #options: ThreadsPanelOptions;
  #filter: InboxFilter = "all";
  #pages = 1;
  readonly #selected = new Set<string>();
  /** The thread a shift-click range starts from: the last one selected or unselected on its own. */
  #anchor: string | null = null;
  #drag: DragSelect | null = null;
  /** A drag-select just ended: the click its release makes must not open the row it ended on. */
  #swallowClick = false;
  /** Threads deleted but still undoable: hidden here, sent to the daemon when the undo runs out. */
  #pendingDelete: { ids: Set<string>; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Threads whose delete was sent and not yet answered: still hidden, back in view only if the delete fails. */
  readonly #deleting = new Set<string>();
  /** Counts {@link clear}s: a delete answered after the bar switched daemons belongs to the old one and is ignored. */
  #generation = 0;
  #busy = false;
  #supportsDelivery = false;

  /** `options` connects the panel to the bar: counts, the remembered filter and the daemon requests for actions. */
  constructor(options: ThreadsPanelOptions = {}) {
    this.#options = options;
    for (const filter of FILTERS) {
      const button = h("button", { type: "button", class: "chip", "data-filter": filter, "aria-pressed": "false" });
      button.addEventListener("click", () => {
        this.filter = filter;
        this.#options.onFilter?.(filter);
      });
      this.#filterButtons.set(filter, button);
      this.#filters.append(button);
    }
    for (const action of ACTIONS) {
      // Icons only, so every action fits beside the count; each names itself in its tooltip and to assistive technology.
      const button = h("button", {
        type: "button", class: `icon action${action === "delete" ? " danger" : ""}`, "data-bulk": action,
        "aria-label": `${ACTION_LABELS[action]}: selected threads`, "data-tip": ACTION_LABELS[action],
        "data-tip-detail": action === "delete" ? "You can undo for a few seconds" : null,
      }, icon(ACTION_ICONS[action]));
      button.addEventListener("click", () => this.#act(action, [...this.#selected]));
      this.#bulkButtons.set(action, button);
      this.#bulkActions.append(button);
    }
    this.#bulkActions.append(this.#clearSelection);
    this.#clearSelection.addEventListener("click", () => this.clearSelection());
    this.#selectAll.addEventListener("change", () => this.#toggleAll(this.#selectAll.checked));
    this.#moreButton.addEventListener("click", (event) => {
      const shownBefore = this.#visible().length;
      this.#pages += 1;
      this.#render();
      // From the keyboard (a click with no pointer), focus moves to the first thread just listed, so Tab goes on
      // through the new rows instead of skipping them or leaving the inbox with the button gone.
      if (event.detail === 0) {
        const first = this.#visible()[shownBefore];
        if (first) this.#rows.get(first.id)?.element.querySelector<HTMLElement>("summary")?.focus();
      }
    });
    this.#scroller.append(this.#empty, this.#filteredEmpty, this.#list, this.#moreButton, this.#older);
    this.element = h("section", { class: "section inbox", "data-section": "threads", "aria-label": "Feedback threads" },
      this.#filters,
      h("div", { class: "bulk", "data-role": "bulk" }, h("label", { class: "thread-gutter" }, this.#selectAll), this.#bulkText, this.#bulkActions),
      this.#error, this.#undo, this.#scroller);
    this.#listenForSelection();
    this.#render();
  }

  /** Where the scrolling list starts on screen, below the filters and the selection row. */
  get listTop(): number {
    return this.#scroller.getBoundingClientRect().top;
  }

  /** Brings every row in line with the built-in agent's threads and availability. */
  syncAgent(): void {
    for (const row of this.#rows.values()) row.syncAgent();
  }

  /** Focuses the inbox's first control: the button of the filter shown. */
  focusFirst(): void {
    this.#filterButtons.get(this.#filter)?.focus();
  }

  /** Which threads are listed. Changing it goes back to the first page and keeps the selection. */
  get filter(): InboxFilter {
    return this.#filter;
  }

  set filter(filter: InboxFilter) {
    if (filter === this.#filter) return;
    this.#filter = filter;
    this.#pages = 1;
    // A selection never reaches threads the user cannot see.
    this.#selected.clear();
    this.#anchor = null;
    this.#scroller.scrollTop = 0;
    this.#render();
  }

  /** Threads kept (the newest {@link MAX_SHOWN_THREADS}) that still need the agent: open, in progress or needing info. */
  get openCount(): number {
    return this.#state.shown().filter((item) => filterOf(item.status) === "open" || filterOf(item.status) === "progress").length;
  }

  /** How many threads are selected. */
  get selectionSize(): number {
    return this.#selected.size;
  }

  /** Every thread kept, newest first, leaving out deletes still undoable or being sent (the comment pins read them). */
  get threads(): readonly Feedback[] {
    return this.#live();
  }

  /** Whether a thread is deleted here: waiting for its undo to run out, or sent and not yet answered. */
  #hiddenByDelete(id: string): boolean {
    return this.#pendingDelete?.ids.has(id) === true || this.#deleting.has(id);
  }

  /** The kept threads, newest first, leaving out the ones deleted here. */
  #live(): Feedback[] {
    return this.#state.shown().filter((item) => !this.#hiddenByDelete(item.id));
  }

  /**
   * Shows a thread: lists it (switching to a filter that has it, and paging to it), opens it, scrolls it into view and
   * highlights it briefly. Returns whether the thread is held.
   */
  reveal(id: string, moveFocus = true): boolean {
    const item = this.#state.get(id);
    if (!item || this.#hiddenByDelete(id)) return false;
    if (!inFilter(item.status, this.#filter)) {
      this.filter = filterOf(item.status) === "archived" ? "archived" : "all";
      this.#options.onFilter?.(this.#filter);
    }
    const index = this.#filtered().findIndex((each) => each.id === id);
    if (index >= THREADS_PAGE_SIZE * this.#pages) this.#pages = Math.floor(index / THREADS_PAGE_SIZE) + 1;
    this.#render();
    const row = this.#rows.get(id);
    if (!row) return false;
    const details = row.element.querySelector("details");
    if (details) details.open = true;
    row.element.scrollIntoView({ block: "nearest" });
    row.element.toggleAttribute("data-revealed", true);
    setTimeout(() => row.element.removeAttribute("data-revealed"), 1600);
    if (moveFocus) row.element.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
    return true;
  }

  clearSelection(): void {
    if (this.#selected.size === 0) return;
    // Focus on a bulk action (which clearing hides) moves to the select-all box, so it stays in the inbox.
    const root = this.element.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    const refocus = active !== null && this.#bulkActions.contains(active);
    this.#selected.clear();
    this.#anchor = null;
    this.#render();
    if (refocus) this.#selectAll.focus();
  }

  /**
   * Merges an item from an event; see {@link ThreadsState.merge}. Returns whether the event's copy is current (applied,
   * or as recent as the one held) rather than stale, so it may take precedence over a listing in flight.
   */
  merge(item: Feedback): boolean {
    const result = this.#state.merge(item);
    if (result === "changed") this.#render();
    return result !== "stale";
  }

  /**
   * Replaces the threads with a complete listing; see {@link ThreadsState.applyListing}. Returns whether the listing
   * was complete, so a fresh one is needed when it was not.
   */
  replace(items: readonly Feedback[], touched: ReadonlySet<string>): boolean {
    const { changed, complete } = this.#state.applyListing(items, touched);
    // A thread under Undo that the daemon no longer lists (deleted elsewhere while the socket was down), and that no
    // event touched meanwhile: Undo no longer covers it. Checked against the listing itself, not the rows kept here,
    // which hold only the newest threads.
    const listed = new Set(items.map((item) => item.id));
    for (const id of [...(this.#pendingDelete?.ids ?? [])]) if (!listed.has(id) && !touched.has(id)) this.#forgetPending(id);
    if (changed) this.#render();
    return complete;
  }

  /** `id` is gone for good: the pending Undo no longer covers it, and goes once it covers nothing. */
  #forgetPending(id: string): void {
    const pending = this.#pendingDelete;
    if (!pending?.ids.delete(id)) return;
    if (pending.ids.size === 0) this.#dropPendingDelete();
    else {
      const label = this.#undo.querySelector("span");
      if (label) label.textContent = `Deleted ${plural(pending.ids.size, "thread")}.`;
    }
  }

  /** A thread was deleted (here or elsewhere): it goes for good. */
  remove(id: string): void {
    const had = this.#state.remove(id);
    this.#selected.delete(id);
    // Deleted for good (from another tab, say) while its Undo still shows: Undo no longer covers it.
    this.#forgetPending(id);
    if (!had) return;
    this.#render();
    this.#backfill();
  }

  /** Asks for a listing when the kept threads have room for older ones the bar knows of but holds no copy of. */
  #backfill(): void {
    if (this.#state.total > this.#state.shown().length) this.#options.onNeedListing?.();
  }

  /** Whether every thread in view has its latest content; see {@link ThreadsState.complete}. */
  get complete(): boolean {
    return this.#state.complete;
  }

  set supportsDelivery(value: boolean) {
    if (this.#supportsDelivery === value) return;
    this.#supportsDelivery = value;
    this.#render();
  }

  get supportsDelivery(): boolean {
    return this.#supportsDelivery;
  }

  /** Updates the age on the listed rows without changing the inbox or its focus. */
  refreshDeliveryAges(now: number): void {
    for (const item of this.#visible()) this.#rows.get(item.id)?.refreshProgress(item, this.#supportsDelivery, now);
  }

  /** Forgets every thread, as when the bar switches to another daemon. A delete still undoable is dropped. */
  clear(): void {
    this.#generation += 1;
    this.#deleting.clear();
    // A status change or delete still running for the old daemon no longer holds this inbox busy or shows its error.
    this.#setBusy(false);
    this.#showError(null);
    this.#dropPendingDelete();
    this.#selected.clear();
    this.#anchor = null;
    if (this.#state.clear()) this.#render();
  }

  /** Sends a delete still waiting for its undo now, as when the page goes away. */
  flushDeletes(): void {
    const pending = this.#pendingDelete;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pendingDelete = null;
    this.#hideUndo();
    void this.#sendDelete([...pending.ids]);
  }

  /** The threads the current filter lists, newest first, leaving out the ones deleted here. */
  #filtered(): Feedback[] {
    return this.#live().filter((item) => inFilter(item.status, this.#filter));
  }

  #act(action: ThreadAction, ids: readonly string[]): void {
    if (this.#busy || ids.length === 0) return;
    const items = ids.map((id) => this.#state.get(id)).filter((item): item is Feedback => item !== undefined);
    const targets = items.filter((item) => actionApplies(action, item.status)).map((item) => item.id);
    if (targets.length === 0) return;
    this.#showError(null);
    if (action === "delete") {
      this.#deleteWithUndo(targets);
      return;
    }
    const status = ACTION_STATUS[action];
    const onStatus = this.#options.onStatus;
    if (!onStatus) return;
    this.#setBusy(true);
    const generation = this.#generation;
    onStatus(targets, status).then(() => {
      if (generation !== this.#generation) return;
      const done = { done: "marked done", reopen: "reopened", archive: "archived" }[action];
      this.#options.announce?.(`${plural(targets.length, "thread")} ${done}.`);
      for (const id of targets) this.#selected.delete(id);
    }, (error: unknown) => {
      // An answer from the daemon the bar has since switched away from says nothing about this inbox.
      if (generation === this.#generation) this.#showError((error as Error).message);
    }).finally(() => {
      if (generation !== this.#generation) return;
      this.#setBusy(false);
      this.#render();
    });
  }

  /**
   * Posts a reply from a thread's reply box; the stream (or the listing that follows) brings the reply into the thread.
   * A failure shows in the box, or in the inbox when the box is no longer in view.
   */
  async #sendReply(id: string, text: string): Promise<void> {
    const generation = this.#generation;
    // A send starting again replaces what an earlier one showed in the inbox.
    if (this.#error.textContent?.startsWith(REPLY_ERROR_PREFIX)) this.#showError(null);
    try {
      await this.#options.onReply!(id, text);
    } catch (error) {
      // An answer from the daemon the bar has since switched away from says nothing about this inbox.
      if (generation === this.#generation && this.#rows.get(id)?.replyShown !== true) this.#showError(`${REPLY_ERROR_PREFIX}${(error as Error).message}`);
      throw error;
    }
    if (generation === this.#generation) this.#options.announce?.("Reply sent.");
  }

  #deleteWithUndo(ids: readonly string[]): void {
    // A second delete sends the first one's at once, so there is only ever one Undo.
    this.flushDeletes();
    const set = new Set(ids);
    for (const id of ids) this.#selected.delete(id);
    const timer = setTimeout(() => this.flushDeletes(), DELETE_UNDO_MS);
    this.#pendingDelete = { ids: set, timer };
    // Focus on what the delete hides (the deleted row, or a bulk action) moves to Undo, so the keyboard can take it back.
    const root = this.element.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    const focusLost = active !== null && (this.#bulkActions.contains(active) || ids.some((id) => this.#rows.get(id)?.element.contains(active)));
    const undo = h("button", { type: "button", class: "link", "data-role": "undo-delete" }, "Undo");
    undo.addEventListener("click", () => {
      const pending = this.#pendingDelete;
      if (pending) clearTimeout(pending.timer);
      this.#pendingDelete = null;
      this.#options.announce?.("Delete undone.");
      this.#render();
      // Focus goes back to the first restored row (one deleted elsewhere meanwhile is not restored).
      const first = ids.find((id) => pending?.ids.has(id));
      this.#hideUndo(first === undefined ? null : this.#rows.get(first)?.element.querySelector<HTMLElement>("summary") ?? null);
    });
    this.#undo.replaceChildren(h("span", {}, `Deleted ${plural(ids.length, "thread")}.`), undo);
    this.#undo.hidden = false;
    this.#options.announce?.(`Deleted ${plural(ids.length, "thread")}. Undo is in the inbox for a few seconds.`);
    this.#render();
    if (focusLost) undo.focus();
  }

  /** Hides Undo; focus on it moves to `next`, or to the select-all box, so it stays in the inbox. */
  #hideUndo(next: HTMLElement | null = null): void {
    const root = this.element.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    const hadFocus = active !== null && this.#undo.contains(active);
    this.#undo.hidden = true;
    if (!hadFocus) return;
    // The select-all box is disabled when nothing is listed: then the chosen filter takes focus.
    const fallback = this.#selectAll.disabled ? this.#filterButtons.get(this.#filter)! : this.#selectAll;
    (next ?? fallback).focus();
  }

  #dropPendingDelete(): void {
    const pending = this.#pendingDelete;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pendingDelete = null;
    this.#hideUndo();
  }

  /** Sends a delete; its threads stay hidden until the daemon answers, and come back only if it failed. */
  async #sendDelete(ids: readonly string[]): Promise<void> {
    const onDelete = this.#options.onDelete;
    if (!onDelete) return;
    const generation = this.#generation;
    for (const id of ids) this.#deleting.add(id);
    this.#render();
    let outcome: { failed: readonly string[]; message: string | null };
    try {
      outcome = await onDelete(ids);
    } catch (error) {
      outcome = { failed: ids, message: (error as Error).message };
    }
    // Answered after a switch to another daemon: these ids mean nothing there.
    if (generation !== this.#generation) return;
    // The ones that went are gone, even when others failed: those come back with the reason.
    for (const id of ids) {
      this.#deleting.delete(id);
      if (!outcome.failed.includes(id)) this.#state.remove(id);
    }
    if (outcome.message) this.#showError(outcome.message);
    this.#render();
    this.#backfill();
  }

  #setBusy(busy: boolean): void {
    this.#busy = busy;
    this.element.toggleAttribute("data-busy", busy);
  }

  #showError(message: string | null): void {
    this.#error.textContent = message ?? "";
    this.#error.hidden = !message;
  }

  #toggleAll(on: boolean): void {
    const listed = this.#visible().map((item) => item.id);
    for (const id of listed) {
      if (on) this.#selected.add(id);
      else this.#selected.delete(id);
    }
    this.#anchor = null;
    this.#render();
  }

  /** The listed page: the first {@link THREADS_PAGE_SIZE} times the pages shown of the filtered threads. */
  #visible(): Feedback[] {
    return this.#filtered().slice(0, THREADS_PAGE_SIZE * this.#pages);
  }

  /** Selects or unselects `id`, or with `range` every listed thread from the anchor to it, to match `on`. */
  #select(id: string, on: boolean, range: boolean): void {
    const listed = this.#visible().map((item) => item.id);
    const from = range && this.#anchor !== null ? listed.indexOf(this.#anchor) : -1;
    const to = listed.indexOf(id);
    if (from >= 0 && to >= 0) {
      for (const each of listed.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        if (on) this.#selected.add(each);
        else this.#selected.delete(each);
      }
    } else if (on) {
      this.#selected.add(id);
    } else {
      this.#selected.delete(id);
    }
    if (!range) this.#anchor = id;
    this.#render();
  }

  #rowOf(target: EventTarget | null | undefined): ThreadItem | null {
    const li = target instanceof Element ? target.closest("li.thread") : null;
    const id = li instanceof HTMLElement ? li.dataset.feedbackId : undefined;
    return id ? this.#rows.get(id) ?? null : null;
  }

  /**
   * Selection by pointer: the checkbox (shift for a range), Ctrl/Cmd-click or shift-click anywhere on a row's summary,
   * and dragging from one row across others, which selects every row between where it started and where it is.
   */
  #listenForSelection(): void {
    this.#list.addEventListener("click", (event) => {
      if (this.#swallowClick) {
        this.#swallowClick = false;
        event.preventDefault();
        return;
      }
      const target = event.target as Element;
      const row = this.#rowOf(target);
      if (!row) return;
      if (target === row.checkbox) {
        this.#select(row.id, row.checkbox.checked, event.shiftKey);
        return;
      }
      // Modifier clicks on the summary select instead of opening the thread.
      if (!target.closest("summary")) return;
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        this.#select(row.id, !this.#selected.has(row.id), false);
      } else if (event.shiftKey) {
        event.preventDefault();
        this.#select(row.id, true, true);
      }
    });
    this.#list.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.pointerType === "touch") return;
      const target = event.target as Element;
      const row = this.#rowOf(target);
      // Drags start on the summary or the checkbox gutter, never in a thread's opened content (text stays selectable).
      if (!row || !(target.closest("summary") || target.closest(".thread-gutter"))) return;
      this.#swallowClick = false;
      this.#drag = { pointerId: event.pointerId, anchor: row.id, base: new Set(this.#selected), active: false };
      window.addEventListener("pointerup", this.#onWindowRelease, true);
      window.addEventListener("pointercancel", this.#onWindowRelease, true);
    });
    this.#list.addEventListener("pointermove", (event) => {
      const drag = this.#drag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if ((event.buttons & 1) === 0) {
        this.#endDrag();
        return;
      }
      // The pointer is captured by nothing, so the row under it is the event's target.
      const row = this.#rowOf(event.target);
      if (!row) return;
      if (!drag.active) {
        if (row.id === drag.anchor) return;
        drag.active = true;
        this.#list.toggleAttribute("data-dragging", true);
        (this.element.getRootNode() as Document | ShadowRoot & { getSelection?: () => Selection | null })
          .getSelection?.()?.removeAllRanges();
      }
      event.preventDefault();
      this.#autoScroll(event.clientY);
      const listed = this.#visible().map((item) => item.id);
      const from = listed.indexOf(drag.anchor);
      const to = listed.indexOf(row.id);
      if (from < 0 || to < 0) return;
      this.#selected.clear();
      for (const id of drag.base) this.#selected.add(id);
      for (const id of listed.slice(Math.min(from, to), Math.max(from, to) + 1)) this.#selected.add(id);
      this.#anchor = drag.anchor;
      this.#render();
    });
    const finish = (event: PointerEvent): void => {
      if (!this.#drag || event.pointerId !== this.#drag.pointerId) return;
      if (this.#drag.active) {
        // The click this release makes (if any: one that ends on another row lands on the list) comes in this task.
        this.#swallowClick = true;
        setTimeout(() => {
          this.#swallowClick = false;
        }, 0);
      }
      this.#endDrag();
    };
    this.#list.addEventListener("pointerup", finish);
    this.#list.addEventListener("pointercancel", (event) => {
      finish(event);
      this.#swallowClick = false;
    });
    // A drag released outside the list ends on the window's release (see #onWindowRelease), or on a move without the
    // button held.
    this.element.addEventListener("pointerleave", (event) => {
      if (this.#drag && (event.buttons & 1) === 0) this.#endDrag();
    });
  }

  /** Scrolls the list while a drag-select is held near its top or bottom edge. */
  #autoScroll(y: number): void {
    const box = this.#scroller.getBoundingClientRect();
    const edge = 28;
    if (y < box.top + edge) this.#scroller.scrollTop -= 12;
    else if (y > box.bottom - edge) this.#scroller.scrollTop += 12;
  }

  #endDrag(): void {
    this.#drag = null;
    this.#list.removeAttribute("data-dragging");
    window.removeEventListener("pointerup", this.#onWindowRelease, true);
    window.removeEventListener("pointercancel", this.#onWindowRelease, true);
  }

  /** A drag released anywhere (outside the list, outside the bar) ends there. */
  readonly #onWindowRelease = (event: PointerEvent): void => {
    if (!this.#drag || event.pointerId !== this.#drag.pointerId) return;
    // A release on the list is handled there (it may need to swallow the click that follows).
    if (event.composedPath().includes(this.#list)) return;
    this.#endDrag();
  };

  #render(): void {
    const shown = this.#state.shown();
    const total = this.#state.total;
    const live = this.#live();
    const liveIds = new Set(live.map((item) => item.id));
    const filtered = this.#filtered();
    const visible = filtered.slice(0, THREADS_PAGE_SIZE * this.#pages);
    const visibleIds = new Set(visible.map((item) => item.id));
    // A selection only ever holds threads the user can see: one that left the filter (an agent changed it) or the page
    // (newer threads pushed it down) drops out, so a bulk action never reaches it.
    for (const id of this.#selected) if (!visibleIds.has(id)) this.#selected.delete(id);
    if (this.#anchor !== null && !visibleIds.has(this.#anchor)) this.#anchor = null;
    // Focus inside a row that this render removes (an agent marked it done under Open) moves to the row now in its place.
    const focused = (this.element.getRootNode() as Document | ShadowRoot).activeElement;
    const focusedRow = focused && this.#list.contains(focused) ? focused.closest("li.thread") : null;
    const focusedIndex = focusedRow ? [...this.#list.children].indexOf(focusedRow) : -1;
    for (const [id, row] of this.#rows) {
      if (liveIds.has(id) && visibleIds.has(id)) continue;
      row.element.remove();
      // Rows that went for good are forgotten; rows only filtered out or past the page keep their open state.
      if (!this.#state.get(id)) this.#rows.delete(id);
    }
    // Creation order never changes, so existing rows keep their places (and focus); only new rows are inserted.
    let previous: Element | null = null;
    for (const item of visible) {
      let row = this.#rows.get(item.id);
      if (row) row.update(item, this.#supportsDelivery);
      else {
        row = new ThreadItem(item, this.#supportsDelivery, (action, id) => this.#act(action, [id]), this.#options.onReply && ((id, text) => this.#sendReply(id, text)), this.#options.agent);
        this.#rows.set(item.id, row);
      }
      row.selected = this.#selected.has(item.id);
      if (row.element.previousElementSibling !== previous || row.element.parentElement !== this.#list) {
        if (previous) previous.after(row.element);
        else this.#list.prepend(row.element);
      }
      previous = row.element;
    }
    // Only when the row itself left: a row that rebuilt its actions has already put focus back on the new button.
    if (focusedRow && focusedIndex !== -1 && !this.#list.contains(focusedRow)) {
      const rows = this.#list.children;
      const next = rows[Math.min(focusedIndex, rows.length - 1)]?.querySelector<HTMLElement>("summary");
      (next ?? this.#filterButtons.get(this.#filter))?.focus();
    }
    const counts: Record<InboxFilter, number> = { all: 0, open: 0, progress: 0, done: 0, archived: 0 };
    for (const item of live) {
      const own = filterOf(item.status);
      counts[own] += 1;
      if (own !== "archived") counts.all += 1;
    }
    for (const [filter, button] of this.#filterButtons) {
      button.replaceChildren(FILTER_LABELS[filter], h("span", { class: "chip-count" }, String(counts[filter])));
      button.setAttribute("aria-pressed", String(filter === this.#filter));
      button.setAttribute("aria-label", `${FILTER_LABELS[filter]}, ${counts[filter]}`);
    }
    // Selection and the page count share one row: the count when nothing is selected, the actions when something is.
    const selected = this.#selected.size;
    const selectedItems = live.filter((item) => this.#selected.has(item.id));
    this.#bulkActions.hidden = selected === 0;
    for (const [action, button] of this.#bulkButtons) {
      const applies = selectedItems.filter((item) => actionApplies(action, item.status)).length;
      button.hidden = applies === 0;
      button.disabled = this.#busy;
    }
    this.#bulkText.textContent = selected > 0
      ? `${selected} selected`
      : filtered.length === 0 ? "" : `${visible.length} of ${filtered.length}`;
    const allVisibleSelected = visible.length > 0 && visible.every((item) => this.#selected.has(item.id));
    this.#selectAll.checked = allVisibleSelected;
    this.#selectAll.indeterminate = selected > 0 && !allVisibleSelected;
    this.#selectAll.disabled = visible.length === 0;
    // Focus on a bulk action that this render hid or disabled (the action no longer applies, the selection cleared, an
    // action is running) moves to the select-all box, or to the filter when nothing is listed, so it stays in the inbox.
    if (focused instanceof HTMLButtonElement && this.#bulkActions.contains(focused)
      && (this.#bulkActions.hidden || focused.hidden || focused.disabled)) {
      (this.#selectAll.disabled ? this.#filterButtons.get(this.#filter) : this.#selectAll)?.focus();
    }
    this.element.toggleAttribute("data-selecting", selected > 0);
    this.#empty.hidden = live.length > 0 || total > shown.length;
    this.#filteredEmpty.hidden = live.length === 0 || filtered.length > 0;
    this.#filteredEmpty.textContent = this.#filter === "all" ? "Nothing here: every thread is archived." : `Nothing in ${FILTER_LABELS[this.#filter]}.`;
    const rest = filtered.length - visible.length;
    this.#moreButton.hidden = rest <= 0;
    this.#moreButton.textContent = `Show ${Math.min(rest, THREADS_PAGE_SIZE)} more`;
    // Only the newest threads are kept; older ones are counted so the totals stay honest.
    const older = total - shown.length;
    this.#older.hidden = older <= 0;
    this.#older.textContent = this.#state.complete
      ? `${plural(older, "older thread")} not loaded. The bar keeps the newest ${MAX_SHOWN_THREADS}.`
      : `${plural(older, "thread")} not shown yet; updating.`;
    this.#options.onChange?.();
  }
}
