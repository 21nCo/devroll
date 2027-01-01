import type { IterationClient } from "../client/index.js";
import type { AgentChoice, Message, MessageContext, Recipient, Thread, ThreadKind, ThreadMarker, TurnState } from "../protocol.js";
import { authorSide, threadHolder, threadSide } from "../side.js";
import { unreadMessages } from "../unread.js";
import { agentForNewMessage, homeOfChoice } from "./agent-picker.js";
import { agentBadge, agentIcon, agentKinds, agentName, attachPopover, contextLabel, errorMessage, h, icon, iconButton, isTurnActive, IterationElement, smallIcon } from "./dom.js";
import { renderAgentText } from "./render-text.js";
import { CHAT_CSS } from "./styles.js";

/** Longest message the protocol accepts. */
const MAX_TEXT_LENGTH = 20_000;
/** How far from the bottom still counts as "at the bottom" for following new text. */
const STICK_DISTANCE = 32;
/** The message field grows to this share of the chat's height, then scrolls. */
const MAX_FIELD_SHARE = 0.4;
const NEW_THREAD_KEY = "";
const OUTSIDE_LATE_MS = 30_000;

type Tool = TurnState["tools"][number];

/**
 * The questions an undo can ask, one at a time: `turn` before anything is undone, `folder` when the daemon says the
 * undo would put the whole project folder back, `ambiguous` for the files somebody else may have changed.
 */
type UndoStep = "turn" | "folder" | "ambiguous";

/** A suggestion in the empty chat: `label` is the button, `text` what it puts in the message field. */
export interface StarterPrompt {
  label: string;
  text: string;
}

const STARTERS: readonly StarterPrompt[] = [
  { label: "Add a section…", text: "Add a section that " },
  { label: "Give me two alternatives for…", text: "Give me two alternatives for " },
  { label: "Tighten the spacing at 390 px", text: "Tighten the spacing at 390 px." },
  { label: "Review this screen for consistency", text: "Review this screen for consistency and list what you would change." },
];
const ELEMENT_STARTERS: readonly StarterPrompt[] = [
  { label: "Change this…", text: "Change this to " },
  { label: "Give me two alternatives for this", text: "Give me two alternatives for this." },
  { label: "Tighten the spacing here", text: "Tighten the spacing here." },
  { label: "Make this match the rest of the screen", text: "Make this match the rest of the screen." },
];

const TOOL_VERBS: ReadonlyArray<readonly [RegExp, string]> = [
  [/edit|write|patch|replace/i, "Editing"], [/read|view|open/i, "Reading"], [/bash|shell|exec|command|run/i, "Running"],
  [/grep|glob|search|find|list/i, "Searching"], [/fetch|web/i, "Fetching"],
];

/** The last part of a path, or the text itself when it is not one. */
function shortSubject(summary: string): string {
  const text = summary.trim().split("\n")[0] ?? "";
  const subject = /^[^\s]+[\\/][^\s]*$/.test(text) ? text.split(/[\\/]/).filter(Boolean).at(-1) ?? text : text;
  return subject.length > 60 ? `${subject.slice(0, 59)}…` : subject;
}

/** One line for what a turn is doing now: its newest tool call in plain words. */
export function activityText(turn: Pick<TurnState, "status" | "tools">): string {
  const count = turn.tools.length;
  if (turn.status === "awaiting-approval") return "Waiting for your approval";
  if (turn.status !== "running") return count === 0 ? "" : `Used ${count} ${count === 1 ? "tool" : "tools"}`;
  const tool = turn.tools.filter((candidate) => candidate.ok === null).at(-1) ?? turn.tools.at(-1);
  if (!tool) return "Thinking…";
  // A namespaced tool (an MCP server's) is named as it is; only the agents' own tools read as verbs.
  const verb = tool.name.includes("__") ? undefined : TOOL_VERBS.find(([pattern]) => pattern.test(tool.name))?.[1];
  const subject = shortSubject(tool.summary);
  return verb ? `${verb} ${subject || "…"}${subject ? "…" : ""}` : `Using ${tool.name}${subject ? `: ${subject}` : "…"}`;
}

function toolLine(tool: Tool): HTMLLIElement {
  const state = tool.ok === null ? "running" : tool.ok ? "done" : "failed";
  return h("li", { "data-state": state, "data-role": "tool" },
    icon(tool.ok === null ? "spinner" : tool.ok ? "check" : "close"),
    h("span", { class: "mono tool-name" }, tool.name),
    h("span", { class: "truncate", title: tool.summary }, tool.summary),
    h("span", { class: "sr-only" }, state));
}

function timeLabel(iso: string, clockOnly = false): HTMLTimeElement {
  const time = new Date(iso);
  const clock = time.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const today = time.toDateString() === new Date().toDateString();
  return h("time", { datetime: iso, title: time.toLocaleString() }, clockOnly || today ? clock : `${time.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${clock}`);
}

/** What a line between the messages means, for the kinds whose own text is short. */
const MARKER_HINTS: Readonly<Record<string, string>> = {
  compacted: "The agent summarised earlier parts of this conversation to make room.",
};

/** A quiet line between two messages: what happened to the agent's session there, and when. */
function markerNode(marker: ThreadMarker): HTMLElement {
  const hint = MARKER_HINTS[marker.kind];
  return h("p", { class: "marker", "data-role": "marker", "data-kind": marker.kind, "data-marker-id": marker.id, title: hint ?? null },
    h("span", {}, marker.text, " · ", timeLabel(marker.createdAt), hint !== undefined && h("span", { class: "sr-only" }, ` ${hint}`)));
}

/** How long Allow stays off on a request that follows an answered one. */
const APPROVAL_PAUSE_MS = 500;

/**
 * `<devroll-chat>`: one thread's messages, the agent's live turn, and the composer. With `threadId` null it is a new
 * thread: the first send creates it. Fires `devroll-thread-created` `{ thread }`, `devroll-message-sent`
 * `{ threadId }` and `devroll-context-cleared`; the agent picker's `devroll-manage-agents` passes through.
 */
export class DevrollChat extends IterationElement {
  static readonly observedAttributes = ["data-theme"];

  #threadId: string | null = null;
  #kind: ThreadKind = "chat";
  #anchor: MessageContext | null = null;
  #pendingContext: MessageContext | null = null;
  #pendingScreenshot: Blob | null = null;
  #pendingUrl: string | null = null;
  /** Unsent composer text by thread id, so switching threads loses nothing. */
  #drafts = new Map<string, string>();
  #busy = false;
  #choosingRecipient = false;
  /** Agent choices of this thread the daemon has not answered yet; a message sent before that could run under the old one. */
  #choosingAgent = 0;
  #answeredApproval: { readonly id: string; readonly at: number } | null = null;
  #agentRouting = false;
  #outsideOnly = false;
  #alwaysRuns = false;
  #outsideTimer: ReturnType<typeof setTimeout> | undefined;
  #routeSignature = "";
  #error: string | null = null;
  /** Threads whose last message was sent without running the built-in agent. */
  readonly #external = new Set<string>();
  /** Turns the user undid here: their leftover draft must not show again. */
  readonly #undone = new Set<string>();
  #stick = true;
  #respondingTo: string | null = null;
  #toolsOpen = false;
  /** Which question about the undo is open, if any. */
  #undoStep: UndoStep | null = null;
  /** The turn the open question is about: the thread's last turn when "Undo" was pressed. */
  #undoTurnId: string | null = null;
  /** The files the last undo of that turn left alone because somebody else may have changed them. */
  #undoLeft: readonly string[] = [];
  /** The files the open question lists: only these are undone when the user agrees. */
  #undoListed: readonly string[] = [];
  /** Ends the wait of a send that was made while the agents were still being listed. */
  #onListed: (() => void) | null = null;
  #messagesOf: string | null = null;
  readonly #messageNodes = new Map<string, HTMLElement>();
  readonly #markerNodes = new Map<string, HTMLElement>();
  #turnSignature = "";
  #draftText: string | null = null;
  #starters = STARTERS;
  #elementStarters = ELEMENT_STARTERS;
  #startersShown: readonly StarterPrompt[] | null = null;
  #placeholder = "Describe the change…  (Enter to send, Shift+Enter for a new line)";

  readonly #emptyTitle = h("h2", {});
  readonly #builtInName = h("span", { class: "truncate" });
  readonly #outsideName = h("span", { class: "truncate" });
  readonly #builtInLock = h("span", { class: "recipient-lock" }, smallIcon("lock"));
  readonly #outsideLock = h("span", { class: "recipient-lock" }, smallIcon("lock"));
  readonly #presenceName = h("span", {});
  readonly #presence = h("span", { class: "presence", "data-role": "outside-presence" }, h("span", { class: "presence-dot", "aria-hidden": "true" }), this.#presenceName);
  readonly #builtIn = h("button", { type: "button", "data-role": "recipient-built-in" }, icon("robot"), this.#builtInName, this.#builtInLock);
  readonly #outside = h("button", { type: "button", "data-role": "recipient-outside" }, icon("terminal"), this.#outsideName, this.#outsideLock, this.#presence);
  readonly #recipients = h("div", { class: "recipients", role: "group", "data-role": "recipients", hidden: true }, this.#builtIn, this.#outside);
  readonly #emptyHint = h("p", { class: "muted" });
  readonly #starterList = h("div", { class: "starters", role: "group", "aria-label": "Suggestions" });
  readonly #empty = h("div", { class: "empty", "data-role": "empty" }, this.#emptyTitle, this.#emptyHint, this.#starterList);
  readonly #earlier = h("slot", { name: "earlier" });
  readonly #turnMeta = h("div", { class: "meta" });
  readonly #toolsBox = h("div", { "data-role": "tools" });
  readonly #approvalBox = h("div", { "data-role": "approval-box" });
  #approvalSize: ResizeObserver | null = null;
  readonly #draftBody = h("div", { class: "body" });
  readonly #draft = h("article", { class: "message draft", "data-author": "agent", "data-role": "draft", "aria-live": "polite", hidden: true }, this.#draftBody);
  readonly #turnBox = h("div", { class: "turn", "data-role": "turn", hidden: true }, this.#turnMeta, this.#toolsBox, this.#approvalBox, this.#draft);
  readonly #notice = h("p", { class: "notice", "data-role": "notice", hidden: true });
  readonly #undo = h("button", { type: "button", class: "quiet", "data-role": "undo", title: "Put back the files this turn changed" }, icon("undo"), "Undo last turn");
  readonly #undoConfirm = h("button", { type: "button", class: "danger", "data-role": "undo-confirm" }, "Undo turn");
  readonly #undoCancel = h("button", { type: "button", "data-role": "undo-cancel" }, "Cancel");
  readonly #undoQuestion = h("div", { class: "confirm", role: "group", "aria-label": "Undo the last turn?", hidden: true },
    h("p", {}, "This puts back the files this turn changed. Files changed again since, or that you or another agent may have changed meanwhile, are left alone."), h("div", { class: "row" }, this.#undoConfirm, this.#undoCancel));
  readonly #undoFolderConfirm = h("button", { type: "button", class: "danger", "data-role": "undo-folder-confirm" }, "Restore the whole folder");
  readonly #undoFolderCancel = h("button", { type: "button", "data-role": "undo-folder-cancel" }, "Cancel");
  readonly #undoFolder = h("div", { class: "confirm", role: "group", "aria-label": "Restore the whole project folder?", "data-role": "undo-folder", hidden: true },
    h("p", {}, "Nothing was undone yet. This turn was recorded by an older version, which kept no record of what the turn changed. "
      + "Undoing it restores the whole project folder to how it was before that turn: every change made since then, by you or by an agent, is lost. New files stay."),
    h("div", { class: "row" }, this.#undoFolderConfirm, this.#undoFolderCancel));
  readonly #undoLeftText = h("span", { role: "status", "data-role": "undo-left" });
  readonly #undoMore = h("button", { type: "button", class: "quiet", "data-role": "undo-ambiguous" }, "Undo those too");
  readonly #undoResult = h("div", { class: "undo-result", "data-role": "undo-result", hidden: true }, this.#undoLeftText, this.#undoMore);
  readonly #undoPaths = h("ul", { class: "paths mono", tabindex: "0", "aria-label": "Files that would be put back", "data-role": "undo-ambiguous-paths" });
  readonly #undoAmbiguousText = h("p", {});
  readonly #undoAmbiguousConfirm = h("button", { type: "button", class: "danger", "data-role": "undo-ambiguous-confirm" }, "Undo these files");
  readonly #undoAmbiguousCancel = h("button", { type: "button", "data-role": "undo-ambiguous-cancel" }, "Cancel");
  readonly #undoAmbiguous = h("div", { class: "confirm", role: "group", "aria-label": "Undo the files that may hold changes of somebody else?", "data-role": "undo-ambiguous-question", hidden: true },
    this.#undoAmbiguousText, this.#undoPaths, h("div", { class: "row" }, this.#undoAmbiguousConfirm, this.#undoAmbiguousCancel));
  readonly #undoRow = h("div", { class: "turn-actions", "data-role": "turn-actions", hidden: true },
    this.#undo, this.#undoResult, this.#undoQuestion, this.#undoFolder, this.#undoAmbiguous);
  readonly #list = h("div", { class: "messages", role: "region", "aria-label": "Conversation", tabindex: "0", "data-role": "messages" },
    this.#earlier, this.#empty, this.#turnBox, this.#notice, this.#undoRow);
  readonly #errorText = h("span", {});
  readonly #errorClose = iconButton("close", "Dismiss", "error-dismiss");
  readonly #banner = h("div", { class: "banner", role: "alert", "data-role": "error", hidden: true }, this.#errorText, this.#errorClose);
  readonly #status = h("p", { class: "status", role: "status", "data-role": "status" });
  readonly #routeStatus = h("span", { role: "status", "data-role": "route-status" });
  readonly #runInstead = h("button", { type: "button", "data-role": "run-instead", hidden: true });
  readonly #routeRow = h("div", { class: "route-status", hidden: true }, this.#routeStatus, this.#runInstead);
  readonly #pendingLabel = h("span", { class: "mono truncate", "data-role": "pending-label" });
  readonly #pendingThumb = h("img", { class: "thumb", alt: "Screenshot of the picked element", hidden: true });
  readonly #pendingRemove = iconButton("close", "Remove the attached element", "pending-remove");
  readonly #pending = h("div", { class: "pending", "data-role": "pending", hidden: true },
    this.#pendingThumb, icon("target"), this.#pendingLabel, this.#pendingRemove);
  readonly #picker = h("devroll-agent-picker", { placement: "top" });
  readonly #text = h("textarea", { rows: "3", maxlength: String(MAX_TEXT_LENGTH), "aria-label": "Message", placeholder: this.#placeholder, "data-role": "text" });
  readonly #send = h("button", { type: "button", class: "primary send", "aria-label": "Send", "data-role": "send" }, icon("send"), h("span", { class: "send-label" }, "Send"));
  readonly #sendMenuButton = h("button", { type: "button", class: "primary send-more", "aria-haspopup": "menu", "aria-label": "More ways to send", title: "More ways to send", "data-role": "send-menu" }, smallIcon("caret"));
  readonly #sendOnly = h("button", { type: "button", role: "menuitem", "data-role": "send-only" },
    h("span", {}, "Send without running the agent"), h("span", { class: "muted small" }, "For an agent that reads threads on its own"));
  readonly #sendMenu = h("div", { class: "menu", role: "menu", "aria-label": "More ways to send", "data-role": "send-options" }, this.#sendOnly);
  readonly #sendGroup = h("div", { class: "send-group" }, this.#send, this.#sendMenuButton);
  readonly #stop = h("button", { type: "button", class: "stop", "data-role": "stop", title: "Stop the agent", hidden: true }, icon("stop"), "Stop");
  readonly #sendPopover = attachPopover(this.#sendMenuButton, this.#sendMenu);

  constructor() {
    super(CHAT_CSS);
    this.root.append(this.#recipients, this.#list, h("div", { class: "footer" },
      this.#banner, this.#status, this.#routeRow,
      h("div", { class: "composer", "data-role": "composer" },
        this.#pending, this.#text,
        h("div", { class: "toolbar" }, this.#picker, h("span", { class: "spacer" }), this.#sendGroup, this.#stop),
        this.#sendMenu)));

    this.#list.addEventListener("scroll", () => {
      this.#stick = this.#list.scrollHeight - this.#list.scrollTop - this.#list.clientHeight <= STICK_DISTANCE;
    });
    this.#earlier.addEventListener("slotchange", () => {
      if (this.#earlier.assignedElements().length > 0) {
        this.#stick = false;
        this.#list.scrollTop = 0;
      }
      this.update();
    });
    this.#errorClose.addEventListener("click", () => this.#setError(null));
    this.#recipients.addEventListener("keydown", (event) => {
      // Let Space activate the button without reaching the canvas's pan shortcut.
      if (event.key === " ") event.stopPropagation();
    });
    this.#builtIn.addEventListener("click", () => void this.#chooseRecipient("built-in"));
    this.#outside.addEventListener("click", () => void this.#chooseRecipient("outside"));
    this.#runInstead.addEventListener("click", () => void this.#runBuiltIn());
    this.#text.addEventListener("input", () => {
      this.#drafts.set(this.#threadId ?? NEW_THREAD_KEY, this.#text.value);
      this.#grow();
      this.update();
    });
    this.#text.addEventListener("keydown", (event) => {
      // Enter that confirms an input method's suggestion is not a send.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") this.#text.blur();
      if (event.key !== "Enter" || event.shiftKey) return;
      event.preventDefault();
      void this.#post(true);
    });
    this.#send.addEventListener("click", () => void this.#post(true));
    this.#sendOnly.addEventListener("click", () => {
      this.#sendPopover.hide();
      void this.#post(false);
    });
    this.#stop.addEventListener("click", () => this.#act((client, threadId) => client.cancelTurn(threadId)));
    this.#undo.addEventListener("click", () => {
      const turnId = this.#thread()?.lastTurnId ?? null;
      // What an earlier undo left is of the turn it was asked about.
      if (turnId !== this.#undoTurnId) this.#undoLeft = [];
      this.#undoTurnId = turnId;
      this.#askUndo("turn", this.#undoCancel);
    });
    this.#undoConfirm.addEventListener("click", () => this.#undoNow({}));
    this.#undoFolderConfirm.addEventListener("click", () => this.#undoNow({ wholeFolder: true }));
    this.#undoMore.addEventListener("click", () => {
      const left = this.#undoLeft;
      this.#undoListed = left;
      const one = left.length === 1;
      this.#undoAmbiguousText.textContent = `The agent's own edits do not explain everything that changed in ${one ? "this file" : "these files"} while it worked. `
        + "Some of it may be yours or another agent's. "
        + `Undoing ${one ? "it puts it" : "them puts each"} back as it was before this turn, and all of those changes are lost.`;
      this.#undoPaths.replaceChildren(...left.map((path) => h("li", { title: path }, path)));
      this.#undoAmbiguousConfirm.textContent = one ? "Undo this file" : `Undo these ${left.length} files`;
      this.#askUndo("ambiguous", this.#undoAmbiguousCancel);
    });
    this.#undoAmbiguousConfirm.addEventListener("click", () => this.#undoNow({ ambiguous: this.#undoListed }));
    for (const cancel of [this.#undoCancel, this.#undoFolderCancel, this.#undoAmbiguousCancel]) {
      cancel.addEventListener("click", () => {
        this.#undoStep = null;
        this.update();
        this.#undo.focus();
      });
    }
    this.#pendingRemove.addEventListener("click", () => {
      this.#clearPending();
      this.#text.focus();
    });
    this.#starterList.addEventListener("click", (event) => {
      const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-role="starter"]') : null;
      const starter = this.#startersShown?.[Number(button?.dataset.index ?? -1)];
      if (!starter) return;
      this.#text.value = starter.text;
      this.#drafts.set(this.#threadId ?? NEW_THREAD_KEY, starter.text);
      this.#grow();
      this.update();
      this.#text.focus();
      this.#text.setSelectionRange(starter.text.length, starter.text.length);
    });
    this.#picker.addEventListener("devroll-agent-change", (event) => {
      const { value } = (event as CustomEvent<{ value: AgentChoice }>).detail;
      if (this.#threadId === null) {
        this.#setError(null);
        void this.client?.setDefaults({ agent: value }).catch((error: unknown) => this.#setError(errorMessage(error)));
      } else {
        this.#choosingAgent += 1;
        this.#act((client, threadId) => client.setAgent(threadId, value).finally(() => {
          this.#choosingAgent -= 1;
        }));
        this.update();
      }
    });
  }

  get threadId(): string | null {
    return this.#threadId;
  }

  /** Every message runs the agent: for a host where no other agent reads the threads. */
  get alwaysRuns(): boolean {
    return this.#alwaysRuns;
  }

  set alwaysRuns(always: boolean) {
    this.#alwaysRuns = always;
    this.update();
  }

  /** A comment thread whose messages are delivered to external agents. */
  set outsideOnly(enabled: boolean) {
    this.#outsideOnly = enabled;
    this.update();
  }

  /** Show the per-thread recipient and route sends to that side. */
  get agentRouting(): boolean {
    return this.#agentRouting;
  }

  set agentRouting(enabled: boolean) {
    if (this.#agentRouting === enabled) return;
    this.#agentRouting = enabled;
    if (!enabled) for (const node of this.#messageNodes.values()) node.querySelector(".receipt")?.remove();
    const thread = this.#thread();
    if (thread) for (const message of thread.messages) {
      if (message.author.kind === "agent") this.#messageNodes.get(message.id)?.querySelector(".meta")?.replaceWith(this.#replyMeta(thread, message));
    }
    this.update();
  }

  set threadId(threadId: string | null) {
    if (threadId === this.#threadId) return;
    this.#drafts.set(this.#threadId ?? NEW_THREAD_KEY, this.#text.value);
    this.#threadId = threadId;
    this.#text.value = this.#drafts.get(threadId ?? NEW_THREAD_KEY) ?? "";
    this.#error = null;
    this.#undoStep = null;
    this.#undoTurnId = null;
    this.#undoLeft = [];
    this.#stick = true;
    this.#grow();
    this.update();
  }

  /** Lets a host retain drafts when the chat is unmounted. Use a separate store for each new-thread context. */
  set drafts(drafts: Map<string, string>) {
    if (drafts === this.#drafts) return;
    this.#drafts = drafts;
    this.#text.value = drafts.get(this.#threadId ?? NEW_THREAD_KEY) ?? "";
    this.#grow();
    this.update();
  }

  /** The kind of thread the first send creates. */
  get kind(): ThreadKind {
    return this.#kind;
  }

  set kind(kind: ThreadKind) {
    this.#kind = kind;
  }

  /** Where the thread the first send creates is pinned. When null, a thread that is not a plain chat is pinned to `pendingContext`. */
  get anchor(): MessageContext | null {
    return this.#anchor;
  }

  set anchor(anchor: MessageContext | null) {
    this.#anchor = anchor;
  }

  /** What the host's picker attached to the next message. */
  get pendingContext(): MessageContext | null {
    return this.#pendingContext;
  }

  set pendingContext(context: MessageContext | null) {
    this.#pendingContext = context;
    this.update();
  }

  /** A PNG of the picked element, sent with the next message. */
  get pendingScreenshot(): Blob | null {
    return this.#pendingScreenshot;
  }

  set pendingScreenshot(screenshot: Blob | null) {
    if (screenshot === this.#pendingScreenshot) return;
    if (this.#pendingUrl) URL.revokeObjectURL(this.#pendingUrl);
    this.#pendingScreenshot = screenshot;
    this.#pendingUrl = screenshot && typeof URL.createObjectURL === "function" ? URL.createObjectURL(screenshot) : null;
    this.update();
  }

  get placeholder(): string {
    return this.#text.placeholder;
  }

  set placeholder(placeholder: string) {
    this.#text.placeholder = placeholder;
  }

  /** The suggestions an empty chat offers. */
  get starters(): readonly StarterPrompt[] {
    return this.#starters;
  }

  set starters(starters: readonly StarterPrompt[]) {
    this.#starters = starters;
    this.update();
  }

  /** The suggestions an empty chat offers while an element is attached. */
  get elementStarters(): readonly StarterPrompt[] {
    return this.#elementStarters;
  }

  set elementStarters(starters: readonly StarterPrompt[]) {
    this.#elementStarters = starters;
    this.update();
  }

  /** Passed on to the agent picker. */
  get modelSuggestions(): Partial<Record<string, readonly string[]>> {
    return this.#picker.modelSuggestions;
  }

  set modelSuggestions(suggestions: Partial<Record<string, readonly string[]>>) {
    this.#picker.modelSuggestions = suggestions;
  }

  /** True while the message field holds text that has not been sent. */
  get hasUnsentText(): boolean {
    return this.#text.value.trim() !== "";
  }

  /** Moves focus to the message field. */
  focusComposer(): void {
    this.#text.focus();
  }

  disconnectedCallback(): void {
    clearTimeout(this.#outsideTimer);
    this.#onListed?.();
    this.#onListed = null;
    super.disconnectedCallback();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    // The picker is in this element's shadow tree, where a `:host([data-theme])` rule of its own cannot see this attribute.
    if (value === null) this.#picker.removeAttribute(name);
    else this.#picker.setAttribute(name, value);
  }

  #thread(): Thread | undefined {
    return this.state?.threads.find(({ id }) => id === this.#threadId);
  }

  /** The agent that would answer a send now. */
  #agent(thread: Thread | undefined): AgentChoice | null {
    return this.#outsideOnly ? null : thread?.agent ?? agentForNewMessage(this.state);
  }

  #recipient(thread: Thread | undefined): Recipient {
    return this.#outsideOnly ? "outside" : (thread && threadSide(thread)) ?? this.state?.defaults?.recipient ?? "built-in";
  }

  #builtInLabel(agent: AgentChoice | null): string {
    return agent ? agentName(agent.agent, this.state?.agents) : "Built-in agent";
  }

  #outsideLabel(thread: Thread | undefined): string {
    const holder = thread && threadHolder(thread, false);
    return (holder?.side === "outside" ? holder.name : null) ?? this.state?.outsideAgents?.[0]?.name ?? "Outside agent";
  }

  async #chooseRecipient(recipient: Recipient): Promise<void> {
    const client = this.client;
    if (!this.#agentRouting || !client || this.#threadId !== null || this.#busy || this.#choosingRecipient || this.#recipient(undefined) === recipient) return;
    this.#error = null;
    this.#choosingRecipient = true;
    this.update();
    try {
      await client.setRecipient(recipient);
    } catch (error) {
      this.#error = errorMessage(error);
    } finally {
      this.#choosingRecipient = false;
      this.update();
    }
  }

  #renderRecipients(thread: Thread | undefined, agent: AgentChoice | null, outside: boolean): void {
    this.#recipients.hidden = !this.#agentRouting || this.#outsideOnly;
    if (!this.#agentRouting) return;
    const locked = this.#threadId !== null;
    const listening = (this.state?.outsideAgents?.length ?? 0) > 0;
    const builtInName = this.#builtInLabel(agent);
    const outsideName = this.#outsideLabel(thread);
    this.#recipients.setAttribute("aria-label", locked ? `${outside ? outsideName : builtInName} answers this thread` : "Who answers");
    this.#builtInName.textContent = builtInName;
    this.#outsideName.textContent = outsideName;
    this.#builtInLock.hidden = !locked || outside;
    this.#outsideLock.hidden = !locked || !outside;
    this.#presence.hidden = locked && !outside;
    this.#presence.toggleAttribute("data-listening", listening);
    this.#presenceName.textContent = listening ? "Listening" : "Away";
    this.#presenceName.classList.toggle("sr-only", listening);
    this.#builtIn.setAttribute("aria-pressed", String(!outside));
    this.#outside.setAttribute("aria-pressed", String(outside));
    for (const button of [this.#builtIn, this.#outside]) {
      button.disabled = locked || !this.client;
      button.setAttribute("aria-disabled", String(button.disabled || this.#busy || this.#choosingRecipient));
    }
    this.#builtIn.title = locked ? (outside ? "Start a new chat to use this agent" : "This thread keeps its agent") : "Runs in Designplane and starts right away";
    this.#outside.title = locked ? (outside ? "This thread keeps its agent" : "Start a new chat to use this agent") : listening ? "Listening now, over MCP" : "Messages are kept until an outside agent listens";
  }

  #renderRouteStatus(thread: Thread | undefined, agent: AgentChoice | null, outside: boolean, active: boolean): void {
    clearTimeout(this.#outsideTimer);
    let text = "";
    let after = "";
    let badge: { side: Recipient; name: string; busy?: boolean } | undefined;
    let offer = false;
    if (this.#agentRouting) {
      const builtIn = this.#builtInLabel(agent);
      const name = this.#outsideLabel(thread);
      const listening = (this.state?.outsideAgents?.length ?? 0) > 0;
      if (thread?.claim || thread?.status === "working" || active) {
        badge = { side: thread?.claim || outside ? "outside" : "built-in", name: thread?.claim?.by ?? (outside ? name : builtIn), busy: true };
        after = " is working on this";
      } else if (thread?.status === "archived") {
        text = "This thread is archived. Sending opens it again.";
      } else if (outside) {
        const waiting = thread && unreadMessages(thread).at(-1);
        if (waiting) {
          const remaining = Date.parse(waiting.createdAt) + OUTSIDE_LATE_MS - Date.now();
          badge = { side: "outside", name };
          if (!listening) {
            text = "Kept until ";
            after = " listens";
          } else if (remaining <= 0) after = " has not started yet";
          else {
            text = "Sent to ";
            if (this.isConnected) this.#outsideTimer = setTimeout(() => this.update(), remaining);
          }
          offer = !listening || remaining <= 0;
        } else if (!listening && (!thread || thread.status === "open")) {
          text = `Your message waits here until ${name} listens.`;
        }
      }
      this.#runInstead.textContent = `Run ${builtIn} instead`;
    }
    const signature = JSON.stringify([text, badge, after]);
    if (this.#routeSignature !== signature) {
      this.#routeSignature = signature;
      this.#routeStatus.replaceChildren(text, ...(badge ? [agentBadge(badge.side, badge.name, badge.busy), after] : []));
    }
    this.#routeRow.hidden = !text && !badge;
    this.#runInstead.hidden = !offer || this.#outsideOnly;
    this.#runInstead.disabled = this.#busy || !this.client;
  }

  async #runBuiltIn(): Promise<void> {
    const client = this.client;
    const thread = this.#thread();
    if (!client || !thread || this.#busy || this.#runInstead.hidden) return;
    const agent = this.#agent(thread);
    if (!agent) {
      this.#setError("Choose a built-in agent in the agent settings first.");
      return;
    }
    this.#busy = true;
    this.#error = null;
    const hadFocus = this.root.activeElement === this.#runInstead;
    this.update();
    try {
      if (!thread.agent) await client.setAgent(thread.id, agent);
      await client.postMessage(thread.id, { text: "Please take this one.", context: null, runAgent: true, moveTo: "built-in" });
    } catch (error) {
      if (this.#threadId === thread.id) this.#error = errorMessage(error);
    } finally {
      this.#busy = false;
      this.update();
      if (hadFocus && this.#threadId === thread.id && this.#runInstead.hidden && this.root.activeElement === null) this.focusComposer();
    }
  }

  /** "Claude Code · Work": the agent's name and, when it says more, the home it runs under. */
  #agentLabel(name: string | null, agent: AgentChoice | null): string {
    if (name && (name === agent?.agent || agentKinds(this.state?.agents).includes(name))) name = agentName(name, this.state?.agents);
    const kind = agent ? agentName(agent.agent, this.state?.agents) : null;
    const home = agent && (name === null || name === kind) ? homeOfChoice(this.state?.homes ?? [], agent)?.label : undefined;
    return [name ?? kind ?? "Agent", home !== kind && home].filter(Boolean).join(" · ");
  }

  /** The agent kind a message's author name stands for, else the thread's agent. */
  #kindOf(name: string | null, agent: AgentChoice | null): string | undefined {
    const wanted = name?.toLowerCase().replace(/\s+/g, "-");
    const agents = this.state?.agents;
    return agentKinds(agents).find((kind) => kind === wanted || agentName(kind, agents) === name) ?? agent?.agent;
  }

  #setError(message: string | null): void {
    this.#error = message;
    this.update();
  }

  /** Runs an action on the open thread and shows its failure; without a thread there is nothing to do yet. */
  #act(action: (client: IterationClient, threadId: string) => Promise<unknown>): void {
    const client = this.client;
    const threadId = this.#threadId;
    if (!client || threadId === null) {
      this.update();
      return;
    }
    this.#error = null;
    action(client, threadId).then(() => this.update(), (error: unknown) => this.#setError(errorMessage(error)));
  }

  /** Opens one of the undo's questions, with the keyboard on the answer that changes nothing. */
  #askUndo(step: UndoStep, cancel: HTMLButtonElement): void {
    this.#undoStep = step;
    this.update();
    cancel.focus();
  }

  /**
   * Undoes the turn the open question is about, with what the user agreed to beyond the turn's own changes. The
   * daemon's answer may open the next question, or leave files that the user can ask for as well.
   */
  #undoNow(agreed: { wholeFolder?: true; ambiguous?: readonly string[] }): void {
    this.#undoStep = null;
    // The turn the question was asked about, not whichever is last by now: another tab may have run one since.
    const turnId = this.#undoTurnId;
    this.#act(async (client, threadId) => {
      const result = await client.undoTurn(threadId, { ...(turnId ? { turnId } : {}), ...agreed });
      const asked = result.needsConfirmation === "whole-folder";
      if (turnId && !asked) this.#undone.add(turnId);
      // The answer is about that turn of that thread: the user may look at another by now.
      if (this.#threadId !== threadId || this.#undoTurnId !== turnId) return;
      this.#undoLeft = asked ? [] : result.ambiguous;
      if (asked) this.#askUndo("folder", this.#undoFolderCancel);
    });
  }

  #clearPending(): void {
    if (!this.#pendingContext && !this.#pendingScreenshot) return;
    this.pendingScreenshot = null;
    this.pendingContext = null;
    this.emit("devroll-context-cleared", {});
  }

  #grow(): void {
    const field = this.#text;
    field.style.height = "auto";
    if (field.scrollHeight === 0) return;
    const limit = Math.max(120, Math.round(this.clientHeight * MAX_FIELD_SHARE));
    field.style.height = `${Math.min(field.scrollHeight, limit)}px`;
    field.style.overflowY = field.scrollHeight > limit ? "auto" : "hidden";
  }

  async #post(runAgent: boolean): Promise<void> {
    const client = this.client;
    if (this.#outsideOnly) runAgent = false;
    let text = this.#text.value.trim();
    /** What was written after the text that was sent; other text stays whole. */
    const unsent = (value: string): string => {
      const rest = value.trimStart().startsWith(text) ? value.trimStart().slice(text.length) : null;
      // A text that only begins with the same letters is another one.
      return rest === null || /^\S/.test(rest) ? value : rest.trimStart();
    };
    if (!client || text === "" || this.#busy || this.#choosingRecipient || this.#choosingAgent > 0 || isTurnActive(this.state?.turns.get(this.#threadId ?? NEW_THREAD_KEY))) return;
    const openedOn = this.#threadId;
    /** The texts of the place this was written at: the user may open the chat at another one meanwhile. */
    const drafts = this.#drafts;
    this.#busy = true;
    this.#error = null;
    let threadId = openedOn;
    try {
      if (runAgent && (this.#agentRouting || !this.#agent(this.#thread())) && client.getState().connection === "loading") {
        // Right after a chat opens the agents are still being listed, and with them the choice: the send waits for that.
        await new Promise<void>((listed) => {
          this.#onListed = listed;
          this.update();
        });
        // The message was written for that thread of that daemon, and may have been written on since.
        text = this.#text.value.trim();
        if (!this.isConnected || this.client !== client || this.#threadId !== openedOn || this.#drafts !== drafts || text === "") return;
      }
      const current = this.#thread();
      const recipient = this.#agentRouting ? this.#recipient(current) : undefined;
      if (recipient) runAgent = recipient === "built-in";
      const agent = this.#agent(current);
      if (runAgent && !agent) {
        this.#error = this.#agentRouting ? "Choose a built-in agent first." : "Choose an agent first, or send without running the agent.";
        return;
      }
      const context = this.#pendingContext;
      const screenshot = this.#pendingScreenshot;
      this.update();
      if (threadId === null) {
        const thread = await client.createThread({
          kind: this.#kind,
          anchor: this.#anchor ?? (this.#kind === "chat" ? null : context),
          agent: recipient === "outside" ? null : agent,
          ...(recipient ? { recipient } : {}),
        });
        threadId = thread.id;
        if (drafts !== this.#drafts) {
          drafts.set(threadId, drafts.get(NEW_THREAD_KEY) ?? "");
          drafts.delete(NEW_THREAD_KEY);
        } else {
          // Set before the event, so a host that answers it by assigning the same id changes nothing.
          if (this.#threadId === null) {
            drafts.set(threadId, this.#text.value);
            drafts.delete(NEW_THREAD_KEY);
            this.#threadId = threadId;
          }
          this.emit("devroll-thread-created", { thread });
        }
      } else {
        if (recipient && current?.status === "archived") await client.setStatus(threadId, "open", "user");
        if (runAgent && agent && current?.agent === null) await client.setAgent(threadId, agent);
      }
      await client.postMessage(threadId, { text, context, runAgent, screenshots: screenshot ? [screenshot] : [] });
      if (runAgent) this.#external.delete(threadId);
      else this.#external.add(threadId);
      const draft = unsent(drafts.get(threadId) ?? "");
      if (draft === "") drafts.delete(threadId);
      else drafts.set(threadId, draft);
      if (this.#threadId === threadId) {
        this.#text.value = unsent(this.#text.value);
        this.#grow();
      }
      this.#stick = true;
      // An element is sent also when its screenshot arrived too late for this message.
      if (context === this.#pendingContext && (context !== null || screenshot === this.#pendingScreenshot)) this.#clearPending();
      this.emit("devroll-message-sent", { threadId });
    } catch (error) {
      this.#error = errorMessage(error);
    } finally {
      this.#busy = false;
      this.update();
      this.#text.focus();
    }
  }

  #respond(turn: TurnState, approvalId: string, behavior: "allow" | "deny"): void {
    this.#respondingTo = approvalId;
    this.#answeredApproval = { id: approvalId, at: Date.now() };
    this.#act((client) => client.respondApproval(turn.threadId, approvalId, { behavior }).finally(() => {
      this.#respondingTo = null;
    }));
    this.update();
  }

  #replyMeta(thread: Thread, message: Message): HTMLElement {
    const side = this.#agentRouting ? authorSide(message) : null;
    const name = side === "outside" ? message.author.name ?? "Outside agent" : this.#agentLabel(message.author.name, thread.agent);
    return h("div", { class: "meta" },
      side ? agentBadge(side, name) : agentIcon(this.#kindOf(message.author.name, thread.agent), 14, this.state?.agents),
      !side && h("span", { class: "truncate" }, name), h("span", { "aria-hidden": "true" }, "·"), timeLabel(message.createdAt));
  }

  #messageNode(thread: Thread, message: Message): HTMLElement {
    const mine = message.author.kind === "user";
    const label = contextLabel(message.context);
    const body = h("div", { class: "body" });
    body.append(renderAgentText(message.text));
    const thumbs = message.attachments.map((attachment) => {
      const image = h("img", { class: "thumb", alt: "Screenshot attached to this message", loading: "lazy", "data-role": "attachment" });
      this.client?.attachmentUrl(thread.id, attachment.id).then((url) => {
        image.src = url;
      }, () => image.remove());
      return image;
    });
    const chip = label !== null && h("span", { class: "chip", "data-role": "context", title: message.context?.target?.selector ?? label }, icon("target"), h("span", { class: "truncate" }, label));
    const pictures = thumbs.length > 0 && h("div", { class: "thumbs" }, ...thumbs);
    const article = h("article", { class: "message", "data-author": message.author.kind, "data-message-id": message.id });
    if (mine) {
      // What the message points at comes first, the way it was attached above the text when it was written.
      const time = timeLabel(message.createdAt);
      time.classList.add("sr-only");
      article.append(h("div", { class: "meta sr-only" }, message.author.name ?? "You", h("span", { class: "legacy-time" }, " · ", time)));
      for (const part of [pictures, chip, body]) if (part) article.append(part);
      body.title = time.title;
    } else {
      article.append(this.#replyMeta(thread, message));
      for (const part of [chip, body, pictures]) if (part) article.append(part);
    }
    return article;
  }

  #renderMessages(thread: Thread | undefined): void {
    if (this.#messagesOf !== this.#threadId) {
      for (const node of [...this.#messageNodes.values(), ...this.#markerNodes.values()]) node.remove();
      this.#messageNodes.clear();
      this.#markerNodes.clear();
      this.#messagesOf = this.#threadId;
    }
    const messages = thread?.messages ?? [];
    const present = new Set(messages.map(({ id }) => id));
    for (const [id, node] of this.#messageNodes) {
      if (present.has(id)) continue;
      node.remove();
      this.#messageNodes.delete(id);
    }
    for (const message of messages) {
      if (!thread || this.#messageNodes.has(message.id)) continue;
      const node = this.#messageNode(thread, message);
      this.#messageNodes.set(message.id, node);
      this.#list.insertBefore(node, this.#turnBox);
    }
    this.#renderMarkers(thread?.markers ?? []);
  }

  /** Refresh receipts independently of the message nodes, which retain their contents across client updates. */
  #renderReceipts(messages: readonly Message[], startedAt: string | undefined): void {
    let answerAt: string | null = null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message) continue;
      if (message.author.kind === "agent") {
        if (authorSide(message)) answerAt = message.createdAt;
        continue;
      }
      const body = this.#messageNodes.get(message.id)?.querySelector(".body");
      if (!body) continue;
      const readAt = message.readAt === undefined
        ? answerAt ?? (startedAt && Date.parse(startedAt) >= Date.parse(message.createdAt) ? startedAt : null)
        : message.readAt;
      let receipt = body.querySelector<HTMLElement>(".receipt");
      if (!receipt) {
        receipt = h("div", { class: "receipt", "data-role": "receipt" }, timeLabel(message.createdAt, true), h("span", { class: "receipt-mark" }));
        body.append(receipt);
      }
      const mark = receipt.querySelector<HTMLElement>(".receipt-mark");
      const label = readAt === null ? "Sent" : `Read at ${new Date(readAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
      if (!mark || mark.title === label) continue;
      receipt.toggleAttribute("data-read", readAt !== null);
      mark.title = label;
      mark.replaceChildren(icon(readAt === null ? "check" : "ticks"), h("span", { class: "sr-only" }, label));
    }
  }

  /** Puts each line after the message it follows, in the order they were written. */
  #renderMarkers(markers: readonly ThreadMarker[]): void {
    const known = new Set(markers.map(({ id }) => id));
    for (const [id, node] of this.#markerNodes) {
      if (known.has(id)) continue;
      node.remove();
      this.#markerNodes.delete(id);
    }
    const last = new Map<string | null, HTMLElement>();
    for (const marker of markers) {
      // A line whose message is gone stays where the conversation ends.
      const anchor = marker.afterMessageId === null ? this.#empty : this.#messageNodes.get(marker.afterMessageId) ?? null;
      const key = anchor ? marker.afterMessageId : "";
      let node = this.#markerNodes.get(marker.id);
      if (!node) {
        node = markerNode(marker);
        this.#markerNodes.set(marker.id, node);
        const before = last.get(key) ?? anchor;
        if (before) before.after(node);
        else this.#list.insertBefore(node, this.#turnBox);
      }
      last.set(key, node);
    }
  }

  #renderTurn(turn: TurnState | undefined, showDraft: boolean, agent: AgentChoice | null): void {
    const current = turn && showDraft ? turn : undefined;
    const signature = JSON.stringify([current?.turnId, current?.status, current?.tools, current?.approval, this.#respondingTo, agent]);
    if (signature !== this.#turnSignature) {
      this.#turnSignature = signature;
      this.#turnMeta.replaceChildren(agentIcon(agent?.agent, 14, this.state?.agents), h("span", { class: "truncate" }, this.#agentLabel(null, agent)));
      const activity = current ? activityText(current) : "";
      const running = isTurnActive(current);
      const line = [running && current?.status === "running" ? icon("spinner") : null, h("span", { class: "truncate", "data-role": "activity" }, activity)];
      this.#toolsBox.replaceChildren();
      if (current && current.tools.length > 0) {
        const count = current.tools.length;
        const used = h("details", { class: "activity", open: this.#toolsOpen, "data-role": "tools-used" },
          h("summary", { "aria-label": `${activity}. ${count} tool ${count === 1 ? "call" : "calls"}, show them` }, ...line, h("span", { class: count < 10 ? "count one-digit" : "count" }, String(count)), smallIcon("caretRight")),
          h("ul", { class: "tools" }, ...current.tools.map(toolLine)));
        used.addEventListener("toggle", () => {
          this.#toolsOpen = used.open;
        });
        this.#toolsBox.append(used);
      } else if (activity !== "") this.#toolsBox.append(h("div", { class: "activity" }, ...line));

      const approval = current?.status === "awaiting-approval" ? current.approval : null;
      if (current && approval) {
        const busy = this.#respondingTo === approval.approvalId;
        // The next request can take the last one's place before the second click of a double click.
        const answered = this.#answeredApproval;
        const early = answered && answered.id !== approval.approvalId ? answered.at + APPROVAL_PAUSE_MS - Date.now() : 0;
        if (early > 0) setTimeout(() => {
          this.#turnSignature = "";
          if (this.isConnected) this.update();
        }, early + 1);
        const allow = h("button", { type: "button", class: "primary", "data-role": "approval-allow", disabled: busy || early > 0 }, icon("check"), "Allow");
        const deny = h("button", { type: "button", "data-role": "approval-deny", disabled: busy }, "Deny");
        allow.addEventListener("click", () => this.#respond(current, approval.approvalId, "allow"));
        deny.addEventListener("click", () => this.#respond(current, approval.approvalId, "deny"));
        const request = h("pre", { class: "summary", tabindex: "0", "aria-label": "What the agent asks to do" }, approval.summary);
        // Says that there is more below until the end was in view. A chat that is not shown yet has no size to tell by.
        const more = h("p", { class: "muted small", "data-role": "approval-more", hidden: true }, "Scroll to read the whole request");
        let seen = false;
        const look = () => {
          const left = request.scrollHeight - request.scrollTop - request.clientHeight;
          seen ||= request.clientHeight > 0 && left <= 1;
          more.hidden = seen || left <= 1;
          if (this.#stick) this.#list.scrollTop = this.#list.scrollHeight;
        };
        request.addEventListener("scroll", look);
        this.#approvalSize?.disconnect();
        this.#approvalSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(look);
        this.#approvalSize?.observe(request);
        this.#approvalBox.replaceChildren(h("div", { class: "approval", role: "group", "aria-label": `Approve ${approval.toolName}`, "data-role": "approval" },
          h("p", { class: "approval-title" }, icon("lock"), h("span", {}, "Allow ", h("strong", {}, approval.toolName), "?")),
          h("p", { class: "muted small" }, "The agent waits until you answer."),
          request, more,
          h("div", { class: "row" }, allow, deny)));
      } else this.#approvalBox.replaceChildren();
    }

    const text = current ? current.draftText : null;
    this.#turnBox.hidden = current === undefined;
    this.#draft.hidden = current === undefined;
    this.#draft.toggleAttribute("data-streaming", isTurnActive(current));
    if (text !== this.#draftText) {
      this.#draftText = text;
      this.#draftBody.replaceChildren(text ? renderAgentText(text) : "");
    }
  }

  #renderEmpty(): void {
    const picked = this.#pendingContext !== null;
    const starters = picked ? this.#elementStarters : this.#starters;
    this.#emptyTitle.textContent = picked ? "What should change here?" : "What should change?";
    this.#emptyHint.textContent = picked ? "The agent gets the element you picked with your message." : "Describe it in plain words. The agent edits the project and shows its work here.";
    if (starters === this.#startersShown) return;
    this.#startersShown = starters;
    this.#starterList.replaceChildren(...starters.map((starter, index) =>
      h("button", { type: "button", class: "starter", "data-role": "starter", "data-index": String(index) }, starter.label)));
  }

  #statusText(thread: Thread | undefined, turn: TurnState | undefined, agent: AgentChoice | null): string {
    if (this.#busy) return this.#onListed ? "Getting the agents ready…" : "Sending…";
    if (turn?.status === "awaiting-approval") return "Waiting for your approval";
    if (turn?.status === "running") return `${agent ? agentName(agent.agent, this.state?.agents) : "The agent"} is working…`;
    if (this.#agentRouting) return "";
    if (thread?.claim) return `${thread.claim.by} is working on this thread`;
    if (thread && this.#external.has(thread.id) && thread.messages.at(-1)?.author.kind === "user") return "Waiting for an external agent";
    if (turn?.status === "failed") return "The agent's turn failed.";
    if (turn?.status === "cancelled") return "Turn stopped.";
    return "";
  }

  protected update(): void {
    const state = this.state;
    // Also without a client: a send that waits must not wait for a listing nobody shows it the end of.
    if (this.#onListed && state?.connection !== "loading") {
      const listed = this.#onListed;
      this.#onListed = null;
      listed();
    }
    const thread = this.#thread();
    const turn = this.#outsideOnly || this.#threadId === null ? undefined : state?.turns.get(this.#threadId);
    const active = isTurnActive(turn);
    // A finished turn's text stays until the thread carries the message it became.
    const showDraft = turn !== undefined && (active || (turn.draftText !== "" && !this.#undone.has(turn.turnId)
      && !(thread?.messages.some((message) => message.turnId === turn.turnId) ?? false)));
    const agent = this.#agent(thread);
    const outside = this.#agentRouting && this.#recipient(thread) === "outside";
    if (this.#agentRouting) this.setAttribute("data-recipient", outside ? "outside" : "built-in");
    else this.removeAttribute("data-recipient");
    this.#renderRecipients(thread, agent, outside);

    this.#renderMessages(thread);
    if (this.#agentRouting) this.#renderReceipts(thread?.messages ?? [], active ? turn?.startedAt : undefined);
    this.#renderTurn(turn, showDraft, agent);
    this.#empty.hidden = (thread?.messages.length ?? 0) > 0 || showDraft || this.#earlier.assignedElements().length > 0;
    if (!this.#empty.hidden) this.#renderEmpty();

    const ended = turn?.status === "failed" || turn?.status === "cancelled";
    this.#notice.hidden = !ended;
    if (ended) this.#notice.replaceChildren(icon(turn.status === "failed" ? "warning" : "stop"), turn.status === "failed" ? "The agent's turn failed." : "You stopped this turn.");
    this.#notice.toggleAttribute("data-failed", turn?.status === "failed");

    // "Undo" sits under the reply of the turn it undoes.
    const undoable = !this.#outsideOnly && Boolean(thread?.lastTurnId) && thread?.lastTurnChanged !== false && !active;
    // A question, and what an undo left, are about one turn: they go when that is no longer the thread's last.
    if ((thread?.lastTurnId ?? null) !== this.#undoTurnId) {
      this.#undoStep = null;
      this.#undoLeft = [];
    }
    const reply = thread?.messages.filter((message) => message.turnId === thread.lastTurnId).at(-1);
    const after = (reply && this.#messageNodes.get(reply.id)) ?? this.#notice;
    if (this.#undoRow.previousSibling !== after) after.after(this.#undoRow);
    const step = undoable ? this.#undoStep : null;
    const left = undoable && step === null ? this.#undoLeft.length : 0;
    this.#undoRow.hidden = !undoable;
    this.#undo.hidden = !undoable || step !== null;
    this.#undo.disabled = this.#busy;
    this.#undoQuestion.hidden = step !== "turn";
    this.#undoFolder.hidden = step !== "folder";
    this.#undoAmbiguous.hidden = step !== "ambiguous";
    this.#undoResult.hidden = left === 0;
    this.#undoLeftText.textContent = left === 0 ? ""
      : `${left} ${left === 1 ? "file was" : "files were"} left alone: the agent's own edits do not explain everything that changed in ${left === 1 ? "it" : "them"}.`;

    this.#banner.hidden = this.#error === null;
    this.#errorText.textContent = this.#error ?? "";
    this.#status.textContent = this.#statusText(thread, turn, agent);
    // The conversation already shows a turn's state; the line still tells a screen reader.
    this.#status.classList.toggle("sr-only", turn !== undefined && !this.#busy && (active || ended));
    this.#renderRouteStatus(thread, agent, outside, active);

    const label = contextLabel(this.#pendingContext);
    this.#pending.hidden = label === null && this.#pendingScreenshot === null;
    this.#pendingLabel.textContent = label ?? "Screenshot";
    this.#pendingLabel.title = this.#pendingContext?.target?.selector ?? "";
    this.#pendingThumb.hidden = this.#pendingUrl === null;
    if (this.#pendingUrl) this.#pendingThumb.src = this.#pendingUrl;
    else this.#pendingThumb.removeAttribute("src");

    this.#picker.client = this.client;
    this.#picker.value = agent;
    this.#picker.disabled = this.#busy || active;
    this.#picker.threadStarted = (thread?.messages.length ?? 0) > 0;
    this.#picker.session = thread?.session ?? null;
    this.#picker.hidden = outside;

    const empty = this.#text.value.trim() === "";
    const blocked = this.#busy || this.#choosingRecipient || this.#choosingAgent > 0 || active || empty || !this.client;
    // While the agents are being listed the choice is not known yet: a send waits for it instead of being refused.
    const unchosen = !outside && !agent && state?.connection !== "loading";
    this.#send.disabled = blocked || unchosen;
    this.#send.title = this.#busy ? "Sending" : empty ? "Write a message first" : unchosen ? "Choose an agent first" : "Send (Enter)";
    this.#sendOnly.disabled = blocked;
    this.#sendMenuButton.disabled = this.#busy || active;
    this.#sendMenuButton.hidden = this.#agentRouting || this.#alwaysRuns;
    this.#sendGroup.toggleAttribute("data-ready", !blocked);
    this.#sendGroup.hidden = active;
    this.#send.hidden = active;
    this.#stop.hidden = !active;
    if (active || this.#agentRouting) this.#sendPopover.hide();

    if (this.#stick) this.#list.scrollTop = this.#list.scrollHeight;
  }
}
