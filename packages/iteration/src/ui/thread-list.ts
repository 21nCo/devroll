import { type Recipient, type Thread, type ThreadKind, type ThreadStatus } from "../protocol.js";
import { threadHolder, threadSide } from "../side.js";
import { agentBadge, agentName, attachPopover, contextLabel, errorMessage, h, icon, iconButton, isTurnActive, IterationElement, relativeTime, smallIcon, type Popover } from "./dom.js";
import { THREAD_LIST_CSS } from "./styles.js";

export interface ThreadFilter {
  kinds?: readonly ThreadKind[];
  statuses?: readonly ThreadStatus[];
}

const STATUS_NAMES: Readonly<Record<ThreadStatus, string>> = {
  open: "Open", working: "Working", "needs-info": "Needs info", done: "Done", archived: "Archived",
};
const EXCERPT_LENGTH = 80;

interface RowAgent {
  readonly side: Recipient;
  readonly name: string;
  readonly busy: boolean;
}

/** A thread's title, or the start of its first message. */
export function threadTitle(thread: Pick<Thread, "title" | "messages">): string {
  const text = thread.title || thread.messages[0]?.text.replace(/\s+/g, " ").trim() || "New thread";
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH - 1)}…` : text;
}

/** What the row menu offers for a thread in `status`: the statuses a person moves it to. */
function statusActions(status: ThreadStatus): ReadonlyArray<{ status: ThreadStatus; label: string; icon: "check" | "undo" | "archive" }> {
  return [
    status === "done" || status === "archived" ? { status: "open", label: "Reopen", icon: "undo" } : { status: "done", label: "Resolve", icon: "check" },
    ...(status === "archived" ? [] : [{ status: "archived", label: "Archive", icon: "archive" } as const]),
  ];
}

/**
 * `<devroll-thread-list>`: the project's threads, newest first; each row's menu resolves, reopens, archives or deletes
 * it. Fires `devroll-thread-selected` with `{ threadId }` (the "New chat" button fires it with `threadId: null`) and
 * `devroll-thread-hovered` with the thread under the pointer or the keyboard, or null.
 */
export class DevrollThreadList extends IterationElement {
  #agentRouting = false;
  #selectedThreadId: string | null = null;
  #filter: ThreadFilter = {};
  #confirming: string | null = null;
  #error: string | null = null;
  #rendered = "";
  #hovered: string | null = null;
  readonly #menus = new Set<Popover>();
  readonly #items = h("ul", { "aria-label": "Threads", "data-role": "threads" });
  readonly #empty = h("p", { class: "empty muted", "data-role": "empty", hidden: true }, "No threads yet.");
  readonly #banner = h("p", { class: "banner", role: "alert", "data-role": "error", hidden: true });

  constructor() {
    super(THREAD_LIST_CSS);
    const create = h("button", { type: "button", "data-role": "new" }, icon("plus"), "New chat");
    create.addEventListener("click", () => this.#select(null));
    // `part` lets a host that has its own title and "New chat" control hide this row: `::part(head) { display: none }`.
    this.root.append(h("div", { class: "head", part: "head" }, h("h2", {}, "Threads"), create), this.#banner, this.#items, this.#empty);
  }

  get selectedThreadId(): string | null {
    return this.#selectedThreadId;
  }

  set selectedThreadId(threadId: string | null) {
    this.#selectedThreadId = threadId;
    this.update();
  }

  get agentRouting(): boolean {
    return this.#agentRouting;
  }

  set agentRouting(enabled: boolean) {
    if (this.#agentRouting === enabled) return;
    this.#agentRouting = enabled;
    this.update();
  }

  /** Which threads to list; an absent or empty list means all. */
  get filter(): ThreadFilter {
    return this.#filter;
  }

  set filter(filter: ThreadFilter) {
    this.#filter = filter;
    this.update();
  }

  #select(threadId: string | null): void {
    this.#selectedThreadId = threadId;
    this.update();
    this.emit("devroll-thread-selected", { threadId });
  }

  /** Tells the host which thread the pointer or the keyboard is on, so it can point at it elsewhere. */
  #hover(threadId: string | null): void {
    if (threadId === this.#hovered) return;
    this.#hovered = threadId;
    this.emit("devroll-thread-hovered", { threadId });
  }

  #run(action: Promise<unknown> | undefined): void {
    this.#error = null;
    action?.catch((error: unknown) => {
      this.#error = errorMessage(error);
    }).finally(() => this.update());
  }

  #rowAgent(thread: Thread, running: boolean): RowAgent | null {
    if (!this.#agentRouting) return null;
    const state = this.state;
    const holder = threadHolder(thread, running);
    const side = threadSide(thread) ?? holder?.side ?? state?.defaults?.recipient ?? "built-in";
    const agent = thread.agent ?? state?.defaults?.agent;
    const fallback = side === "outside" ? state?.outsideAgents?.[0]?.name ?? "Outside agent" : agent ? agentName(agent.agent, state?.agents) : "Built-in agent";
    return { side, name: (holder?.side === side ? holder.name : null) ?? fallback, busy: holder?.busy === true || thread.status === "working" };
  }

  #row(thread: Thread, running: boolean, agent: RowAgent | null): HTMLLIElement {
    const anchor = contextLabel(thread.anchor);
    const working = running || agent?.busy === true;
    const status = working ? "working" : thread.status;
    const open = h("button", { type: "button", class: "open", "data-role": "open", "aria-current": thread.id === this.#selectedThreadId ? "true" : null },
      h("span", { class: "dot", "data-status": status }, status === "working" ? smallIcon("spinner", 14) : status === "done" ? smallIcon("check", 14) : null),
      h("span", { class: "title truncate" }, threadTitle(thread), h("span", { class: "sr-only" }, `, ${STATUS_NAMES[thread.status]}`)),
      h("time", { datetime: thread.updatedAt }, relativeTime(thread.updatedAt)),
      (anchor !== null || working || agent !== null) && h("span", { class: "second" },
        anchor !== null && h("span", { class: "anchor truncate", "data-role": "anchor" }, anchor),
        agent && agentBadge(agent.side, agent.name),
        working && h("span", { class: "running", "data-role": "running" }, "Working")));
    open.addEventListener("click", () => this.#select(thread.id));
    const item = h("li", { "data-thread-id": thread.id, "data-role": "thread", "data-selected": thread.id === this.#selectedThreadId }, open);
    item.addEventListener("pointerenter", () => this.#hover(thread.id));
    item.addEventListener("pointerleave", () => this.#hover(null));
    item.addEventListener("focusin", () => this.#hover(thread.id));
    item.addEventListener("focusout", () => this.#hover(null));

    if (this.#confirming === thread.id) {
      const confirm = h("button", { type: "button", class: "danger", "data-role": "delete-confirm" }, "Delete");
      const cancel = h("button", { type: "button", "data-role": "delete-cancel" }, "Cancel");
      confirm.addEventListener("click", () => {
        this.#confirming = null;
        this.#run(this.client?.deleteThread(thread.id).then(() => {
          if (this.#selectedThreadId === thread.id) this.#select(null);
        }));
      });
      cancel.addEventListener("click", () => {
        this.#confirming = null;
        this.update();
      });
      item.append(h("span", { class: "confirm", role: "group", "aria-label": "Delete this thread?" }, "Delete?", confirm, cancel));
      return item;
    }

    const more = iconButton("more", `Actions for ${threadTitle(thread)}`, "more");
    more.classList.add("more");
    more.setAttribute("aria-haspopup", "menu");
    more.removeAttribute("title");
    const menu = h("div", { class: "menu", role: "menu", "aria-label": "Thread actions", "data-role": "menu" });
    for (const action of statusActions(thread.status)) {
      const entry = h("button", { type: "button", role: "menuitem", "data-role": "status", "data-value": action.status }, icon(action.icon), action.label);
      entry.addEventListener("click", () => {
        popover.hide();
        this.#run(this.client?.setStatus(thread.id, action.status, this.agentRouting ? "user" : undefined));
      });
      menu.append(entry);
    }
    const remove = h("button", { type: "button", role: "menuitem", class: "danger", "data-role": "delete" }, icon("trash"), "Delete");
    remove.addEventListener("click", () => {
      popover.hide();
      this.#confirming = thread.id;
      this.update();
      this.root.querySelector<HTMLElement>('[data-role="delete-cancel"]')?.focus();
    });
    menu.append(remove);
    const popover = attachPopover(more, menu, (shown) => {
      item.toggleAttribute("data-menu-open", shown);
      if (!shown) return;
      // The list scrolls, so the menu is placed against the window: under the button, or above it near the bottom.
      const at = more.getBoundingClientRect();
      const below = at.bottom + menu.offsetHeight + 8 <= window.innerHeight;
      menu.style.top = below ? `${at.bottom + 4}px` : "";
      menu.style.bottom = below ? "" : `${window.innerHeight - at.top + 4}px`;
      menu.style.right = `${Math.max(8, window.innerWidth - at.right)}px`;
    });
    this.#menus.add(popover);
    item.append(more, menu);
    return item;
  }

  protected update(): void {
    const state = this.state;
    const { kinds = [], statuses = [] } = this.#filter;
    const threads = (state?.threads ?? []).filter((thread) =>
      (kinds.length === 0 || kinds.includes(thread.kind)) && (statuses.length === 0 || statuses.includes(thread.status)));
    const rows = threads.map((thread) => {
      const running = isTurnActive(state?.turns.get(thread.id));
      return { thread, running, agent: this.#rowAgent(thread, running) };
    });
    // Streamed text changes the state many times a second; the rows are rebuilt only when what they show changes.
    const signature = JSON.stringify([
      rows.map(({ thread, running, agent }) => [thread.id, threadTitle(thread), thread.status, thread.updatedAt, contextLabel(thread.anchor), running, agent]),
      this.#selectedThreadId, this.#confirming, this.#error,
    ]);
    if (signature === this.#rendered) return;
    this.#rendered = signature;
    for (const menu of this.#menus) menu.hide();
    this.#menus.clear();
    this.#items.replaceChildren(...rows.map(({ thread, running, agent }) => this.#row(thread, running, agent)));
    this.#empty.hidden = rows.length > 0;
    this.#banner.hidden = this.#error === null;
    this.#banner.textContent = this.#error ?? "";
  }
}
