import type { MessageContext, Thread } from "@devroll/iteration";
import type { IterationClient } from "@devroll/iteration/client";
import type { DevrollChat } from "@devroll/iteration/ui";
import {
  AGENT_FEATURE, attachmentFileName, bearerAuthorization, daemonPath, daemonStatusSchema, feedbackDirectorySegments, feedbackEventKey,
  handledInBar, iterbarLayout, safeParseMessage, webSocketProtocols, type Feedback,
} from "@iterbar/core";
import type { DaemonConfig } from "./connection.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";
import type { BarTheme } from "./position.js";

/** Where the daemon mounts the built-in agent's routes, and the WebSocket path of its events. */
export const AGENT_PREFIX = "/iteration";
export const AGENT_EVENTS_PATH = `${AGENT_PREFIX}/events`;

/** Longest comment or reply text carried in the context of a thread started from a feedback item. */
export const CONTEXT_TEXT_LENGTH = 1200;

/** Most replies of a feedback item carried in that context: the latest ones. */
export const CONTEXT_REPLY_LIMIT = 6;

/** Reconnect delays of the agent's event stream, in milliseconds; the last one repeats. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000];

function clip(text: string, length: number): string {
  const trimmed = text.trim();
  return trimmed.length > length ? `${trimmed.slice(0, length - 1)}…` : trimmed;
}

/**
 * What the built-in agent is told about the feedback item a thread is started from: the page, the picked element
 * and its source location, the variants that were showing, and (as `surface`) the item's id, the comment, its
 * latest replies and where its screenshot is in the project. The daemon reads `surface.feedbackId` to keep the item
 * in step with the agent's turns.
 */
export function feedbackAgentContext(feedback: Feedback): MessageContext {
  const screenshot = feedback.screenshot
    ? [...feedbackDirectorySegments(feedback.id), iterbarLayout.attachmentsDirectory, attachmentFileName(feedback.screenshot)].join("/")
    : null;
  return {
    pageUrl: feedback.pageUrl,
    target: feedback.target,
    activeVariants: Object.fromEntries(feedback.activeVariants.map(({ slot, variant }) => [slot, variant])),
    viewportWidth: null,
    surface: {
      feedbackId: feedback.id,
      kind: feedback.kind,
      // This anchor outlives the turn. The daemon tells the agent the live status when it starts work.
      ...(feedback.text.trim() === "" ? {} : { comment: clip(feedback.text, CONTEXT_TEXT_LENGTH) }),
      ...(feedback.kind === "choose_variant" ? { choice: `${feedback.choice.slot}=${feedback.choice.variant}` } : {}),
      ...(screenshot === null ? {} : { screenshot }),
      ...(feedback.replies.length === 0 ? {} : {
        replies: feedback.replies.slice(-CONTEXT_REPLY_LIMIT).map((reply) => ({
          by: reply.author.kind === "agent" ? reply.author.name ?? "agent" : "user",
          text: clip(reply.text, CONTEXT_TEXT_LENGTH),
        })),
      }),
    },
  };
}

/** The id of the feedback item a thread was started from, or `null` for a general chat. */
export function feedbackIdOf(thread: Pick<Thread, "anchor">): string | null {
  const id = thread.anchor?.surface?.feedbackId;
  return typeof id === "string" ? id : null;
}

/** The conversation with the built-in agent started from a feedback item: the newest, when there are several. */
export function threadOfFeedback(threads: readonly Thread[], feedbackId: string): Thread | undefined {
  // The client keeps threads newest first.
  return threads.find((thread) => feedbackIdOf(thread) === feedbackId);
}

/** Whether a feedback reply is the copy of an answer that `thread` already holds (the daemon adds one per turn). */
export function isAgentAnswer(reply: Feedback["replies"][number], thread: Thread | undefined): boolean {
  return reply.author.kind === "agent" && (thread?.messages.some((message) => message.author.kind === "agent" && message.text === reply.text) ?? false);
}

/** Why the built-in agent cannot be used, in words for the bar. */
export function agentProblem(error: unknown): string {
  // Read by its field, not its class: the client's classes are in the part of the bar that loads on first use.
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404) return "The Iterbar daemon that is running has no built-in agent. Restart the dev server to update it.";
  if (status === 401) return "The Iterbar daemon refused the bar's token. Reload the page.";
  return "The built-in agent could not be reached. Check that the dev server is running.";
}

/** A daemon's answer to the bar's question that was not `200`. */
export class AgentProbeError extends Error {
  constructor(readonly status: number) {
    super(`The daemon answered ${status}.`);
    this.name = "AgentProbeError";
  }
}

/**
 * Whether the daemon runs the built-in agent: its `GET /info` lists the feature. Every daemon has that route, so
 * one without an agent (an older one, or a test's stand-in) answers like any other and is asked for nothing else.
 */
export async function daemonRunsAgent(config: DaemonConfig, request: typeof fetch = fetch): Promise<boolean> {
  const response = await request(`${config.url}${daemonPath("getInfo")}?features=1`, { headers: { authorization: bearerAuthorization(config.token) } });
  if (!response.ok) throw new AgentProbeError(response.status);
  const info = safeParseMessage(daemonStatusSchema, await response.json(), "daemon info");
  return info.success && (info.data.features?.includes(AGENT_FEATURE) ?? false);
}

/** `unknown` until the daemon was asked, `asking` meanwhile, then for good `present` or `absent`. */
export type AgentPresence = "unknown" | "asking" | "present" | "absent";

/**
 * Asks once whether a daemon runs the built-in agent. An answer is kept: a daemon without one is never asked again.
 * A question that failed (the daemon did not answer) is asked again by the next {@link ask}.
 */
export class AgentProbe {
  #presence: AgentPresence = "unknown";
  #asking: Promise<AgentPresence> | null = null;
  readonly #probe: () => Promise<boolean>;

  constructor(probe: () => Promise<boolean>) {
    this.#probe = probe;
  }

  get presence(): AgentPresence {
    return this.#presence;
  }

  /** Resolves with `present` or `absent`; rejects, and stays `unknown`, when the daemon could not be asked. */
  ask(): Promise<AgentPresence> {
    if (this.#presence === "present" || this.#presence === "absent") return Promise.resolve(this.#presence);
    this.#presence = "asking";
    this.#asking ??= this.#probe().then((runs) => (this.#presence = runs ? "present" : "absent"), (error: unknown) => {
      this.#presence = "unknown";
      throw error;
    }).finally(() => (this.#asking = null));
    return this.#asking;
  }
}

/**
 * Whether another site shows this page in a frame, at any level. It could place the agent's controls under the
 * user's pointer, so the built-in agent is not offered there: a click must not start it or allow what it asks for.
 */
export function framedByAnotherSite(page: Window): boolean {
  const own = page.location.origin;
  for (let frame = page; frame.parent !== frame;) {
    frame = frame.parent;
    try {
      if (frame.location.origin !== own) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** The author name of the built-in agent's replies ends with this (the daemon writes "Claude Code in the bar"). */
const BAR_AGENT_SUFFIX = " in the bar";

/** Whether a reply is one the daemon added for the built-in agent's answer. */
export function isBarAgentReply(reply: Feedback["replies"][number]): boolean {
  return reply.author.kind === "agent" && (reply.author.name?.endsWith(BAR_AGENT_SUFFIX) ?? false);
}

/**
 * Whether the item waits on the user because the built-in agent finished a turn: stored as `needs-info`, which the
 * agent can choose or the daemon sets if the item is still working. An explicit "done" stays Done.
 */
export function agentReplied(feedback: Pick<Feedback, "status" | "replies">): boolean {
  const last = feedback.replies.at(-1);
  return feedback.status === "needs-info" && last !== undefined && isBarAgentReply(last);
}

/** Another agent's claim on an item: who and since when, where the item says. */
export interface OtherAgentClaim {
  readonly name: string | null;
  /** ISO time the item was delivered to that agent, or `null`. */
  readonly since: string | null;
}

/**
 * The claim of an agent other than the built-in one: the item is `working` and was not handed to the bar's agent,
 * which the daemon does before each of that agent's turns. `null` when nobody else works on it. The name and the
 * time come from the item's delivery record when it has one, and the name else from that agent's last reply.
 */
export function otherAgentClaim(feedback: Feedback): OtherAgentClaim | null {
  if (feedback.status !== "working" || handledInBar(feedback)) return null;
  const delivered = feedback.delivery?.[feedbackEventKey(feedback.id)];
  const replied = feedback.replies.filter((reply) => reply.author.kind === "agent" && !isBarAgentReply(reply)).at(-1);
  return { name: delivered?.deliveredTo ?? replied?.author.name ?? null, since: delivered?.deliveredAt ?? null };
}

/** What the bar says in place of "Ask agent" while another agent has the item. */
export function otherAgentNote(claim: OtherAgentClaim, time: (iso: string) => string = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })): string {
  const who = claim.name === null ? "An agent is" : `An agent (${claim.name}) is`;
  const since = claim.since === null ? "" : `, since ${time(claim.since)}`;
  return `${who} already working on this${since}. It cannot be stopped from here, so "Ask agent" is off until it sets another status.`;
}

/** What a thread row shows of the built-in agent. */
export interface AskState {
  /** The thread's messages go to the built-in agent. */
  readonly asking: boolean;
  /** The chat is in the row. */
  readonly chat: boolean;
  /** The plain reply box, for an agent that waits on the feedback, is in the row. */
  readonly reply: boolean;
  /** Why the built-in agent cannot be asked, shown in place of the chat. */
  readonly note: string | null;
  /** "Ask agent" cannot be pressed: another agent has the item. */
  readonly blocked: boolean;
}

/**
 * A thread row's state. The user's own choice wins; without one the row asks the built-in agent exactly when the
 * item is handed to it. The chat has its own message box, so it replaces the reply box. While another agent works
 * on the item the row cannot ask, and says so.
 */
export function askState(input: {
  /** What the user chose with "Ask agent" on this row; `null` when they have not. */
  readonly choice: boolean | null;
  /** Whether the item is handed to the built-in agent. */
  readonly handed: boolean;
  /** Whether the row is open. */
  readonly open: boolean;
  readonly problem: string | null;
  /** Whether the chat can be shown: the agent's part of the bar is loaded. */
  readonly ready?: boolean;
  /** Whether the thread takes a plain reply now. */
  readonly acceptsReply: boolean;
  /** What to say when another agent has the item; `null` when none has. */
  readonly claimed?: string | null;
}): AskState {
  const blocked = !input.handed && (input.claimed ?? null) !== null;
  const asking = !blocked && (input.choice ?? input.handed);
  const note = blocked ? input.claimed ?? null : asking ? input.problem : null;
  return { asking, chat: asking && input.open && note === null && input.ready !== false, reply: input.acceptsReply && !asking, note, blocked };
}

/**
 * Makes a thread chat's agent picker open below its button, and brings it into view when it opens. Above the button
 * it could reach past the top of the inbox's scroll area, where no scrolling shows it; below, the inbox scrolls to it.
 */
function openPickerBelow(chat: HTMLElement): void {
  const picker = chat.shadowRoot?.querySelector("devroll-agent-picker");
  if (!picker) return;
  picker.removeAttribute("placement");
  picker.addEventListener("click", () => {
    requestAnimationFrame(() => {
      const popover = picker.shadowRoot?.querySelector<HTMLElement>('[data-role="agent-popover"]');
      if (popover && !popover.hidden) popover.scrollIntoView({ block: "nearest" });
    });
  });
}

type View = "chat" | "threads" | "agents";

type AgentUi = typeof import("./agent-ui.js");

export interface BarAgentOptions {
  /** Called when the agent's threads, turns or availability changed. */
  readonly onChange?: () => void;
  /** The user asked for the agent homes from an agent picker: show the chat sheet. */
  readonly onManageAgents?: () => void;
}

/**
 * The bar's side of the built-in agent: one client of the daemon's iteration routes, the chat of each feedback
 * thread, and the Chat sheet (a general chat, its earlier chats, and the agent homes). Nothing is requested until
 * {@link use} is called, so a bar whose user never opens the inbox or the chat makes no agent request.
 */
export class BarAgent {
  readonly element: HTMLElement;
  readonly #options: BarAgentOptions;
  #config: DaemonConfig | null = null;
  #client: IterationClient | null = null;
  #socket: WebSocket | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  #unsubscribe: (() => void) | null = null;
  readonly #listeners = new Set<(event: unknown) => void>();
  #problem: string | null = null;
  #loading = false;
  /** Asks the connected daemon, once, whether it runs the agent. */
  #probe: AgentProbe | null = null;
  /** The daemon is being asked, or the agent's part of the bar is being loaded. */
  #starting = false;
  /** The client and the chat elements, loaded on first use: most pages never open a chat. */
  #ui: AgentUi | null = null;
  #theme: BarTheme = "auto";
  #view: View = "chat";
  readonly #chats = new Map<string, DevrollChat>();
  /** What is typed in each of those chats, by thread id; "" before the conversation is known. */
  readonly #typed = new WeakMap<DevrollChat, Map<string, string>>();
  #general: DevrollChat | null = null;
  readonly #back = h("button", { type: "button", class: "agent-back", "data-role": "agent-back", hidden: true }, icon("caret"), "Back");
  readonly #chatsButton = h("button", { type: "button", class: "chip", "data-role": "agent-chats" }, "Earlier chats");
  readonly #newButton = h("button", { type: "button", class: "chip", "data-role": "agent-new" }, "New chat");
  readonly #agentsButton = h("button", { type: "button", class: "chip", "data-role": "agent-homes" }, "Agents");
  readonly #head = h("div", { class: "agent-head", "data-role": "agent-head" },
    this.#back, this.#chatsButton, this.#newButton, h("span", { class: "spacer" }), this.#agentsButton);
  readonly #notice = h("p", { class: "muted agent-notice", role: "status", "data-role": "agent-notice", hidden: true });
  readonly #body = h("div", { class: "agent-body", "data-role": "agent-body" });

  constructor(options: BarAgentOptions = {}) {
    this.#options = options;
    this.element = h("section", { class: "section agent-chat", "data-section": "chat", "aria-label": "Chat with an agent" },
      this.#head, this.#notice, this.#body);
    this.#back.addEventListener("click", () => this.show("chat"));
    this.#chatsButton.addEventListener("click", () => this.show("threads"));
    this.#agentsButton.addEventListener("click", () => this.show("agents"));
    this.#newButton.addEventListener("click", () => {
      if (this.#general) this.#general.threadId = null;
      this.show("chat");
      this.#general?.focusComposer();
    });
    this.#body.addEventListener("devroll-thread-selected", (event) => {
      const { threadId } = (event as CustomEvent<{ threadId: string | null }>).detail;
      this.show("chat");
      if (this.#general) this.#general.threadId = threadId;
    });
  }

  /** The daemon the agent is reached through; `null` when the bar has none. Another daemon starts everything anew. */
  connect(daemon: DaemonConfig | null): void {
    const config = framedByAnotherSite(window) ? null : daemon;
    if (config?.url === this.#config?.url && config?.token === this.#config?.token) return;
    this.#stop();
    this.#config = config;
    this.#probe = config ? new AgentProbe(() => daemonRunsAgent(config)) : null;
    for (const chat of this.#chats.values()) chat.remove();
    this.#chats.clear();
    this.#general = null;
    this.#body.replaceChildren();
    this.#render();
    this.#options.onChange?.();
  }

  /** Whether the client has been started (see {@link use}). */
  get started(): boolean {
    return this.#client !== null;
  }

  /**
   * What is known of the daemon's agent: `absent` for a daemon that runs none, and without a daemon. The bar shows
   * no agent controls then. `unknown` until the daemon was asked (see {@link use}).
   */
  get presence(): AgentPresence {
    return this.#probe?.presence ?? "absent";
  }

  /** Whether the connected daemon said that it runs no agent. */
  get missing(): boolean {
    return this.#probe?.presence === "absent";
  }

  /** Why the agent cannot be used right now, or `null`. */
  get problem(): string | null {
    if (this.#config === null) return "The built-in agent needs the Iterbar daemon. Start the dev server with the Iterbar plugin.";
    if (this.#probe?.presence === "absent") return agentProblem({ status: 404 });
    return this.#problem;
  }

  /**
   * Starts the agent on first use. The daemon is asked once whether it runs one; only then is the agent's part of
   * the bar loaded and its client started, which lists the threads, turns and agent homes and follows the agent's
   * events. A daemon without an agent gets that one question and nothing more.
   */
  use(): void {
    const config = this.#config;
    const probe = this.#probe;
    if (!config || !probe || probe.presence === "absent" || probe.presence === "asking" || this.#starting) return;
    // A listing that failed is asked for again when the user comes back to a sheet that needs it.
    if (this.#client) {
      if (this.#problem !== null && !this.#loading) this.#refresh(this.#client);
      return;
    }
    this.#starting = true;
    const current = () => this.#config === config && this.#probe === probe;
    probe.ask().then(async (presence) => {
      if (presence !== "present") return null;
      this.#ui ??= await import("./agent-ui.js");
      return this.#ui;
    }).then((ui) => {
      if (!current()) return;
      this.#starting = false;
      if (ui) this.#start(config, ui);
      else this.#render();
      this.#options.onChange?.();
    }, (error: unknown) => {
      if (!current()) return;
      this.#starting = false;
      this.#setProblem(agentProblem(error));
    });
  }

  #start(config: DaemonConfig, ui: AgentUi): void {
    ui.defineIterationElements();
    const client = ui.createIterationClient(ui.createFetchTransport({
      baseUrl: config.url,
      prefix: AGENT_PREFIX,
      token: config.token,
      events: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
    }));
    this.#client = client;
    this.#problem = null;
    this.#unsubscribe = client.subscribe(() => {
      // A chat made before the threads were listed takes up the conversation its comment already has.
      for (const [feedbackId, chat] of this.#chats) if (chat.threadId === null) this.#join(chat, this.thread(feedbackId));
      this.#options.onChange?.();
    });
    this.#refresh(client);
    this.#render();
  }

  set theme(theme: BarTheme) {
    this.#theme = theme;
    for (const element of [...this.#chats.values(), ...this.#body.children]) this.#applyTheme(element);
  }

  /** The conversation with the built-in agent started from a feedback item, once the threads are listed. */
  thread(feedbackId: string): Thread | undefined {
    return threadOfFeedback(this.#client?.getState().threads ?? [], feedbackId);
  }

  /** Whether a chat can be made: the agent's part of the bar is loaded and its client runs. */
  get ready(): boolean {
    return this.#client !== null;
  }

  /**
   * The chat of a feedback item's thread: the conversation started from it, or a new one that its first message
   * starts. Only once the agent is {@link ready}.
   */
  chat(feedback: Feedback): HTMLElement {
    let chat = this.#chats.get(feedback.id);
    if (!chat) {
      chat = h("devroll-chat", { class: "thread-chat", "data-role": "thread-chat" });
      chat.kind = "comment";
      chat.alwaysRuns = true;
      const typed = new Map<string, string>();
      chat.drafts = typed;
      this.#typed.set(chat, typed);
      chat.starters = [];
      chat.elementStarters = [];
      chat.placeholder = "Ask the agent about this comment…  (Enter to send)";
      chat.addEventListener("devroll-manage-agents", () => this.#manageAgents());
      openPickerBelow(chat);
      this.#applyTheme(chat);
      this.#chats.set(feedback.id, chat);
    }
    chat.client = this.#client;
    // A conversation that exists keeps the context it was started with; a new one starts from the item as it is now.
    const thread = this.thread(feedback.id);
    if (thread) this.#join(chat, thread);
    else if (chat.threadId === null) chat.anchor = feedbackAgentContext(feedback);
    return chat;
  }

  /** Shows a conversation in a comment's chat, with what was typed there before it was known. */
  #join(chat: DevrollChat, thread: Thread | undefined): void {
    if (!thread || chat.threadId === thread.id) return;
    const typed = this.#typed.get(chat);
    const text = chat.threadId === null ? typed?.get("") : undefined;
    if (text) typed?.set(thread.id, text);
    chat.threadId = thread.id;
    typed?.delete("");
  }

  /** Forgets the chat of a feedback item that left the inbox. */
  forget(feedbackId: string): void {
    this.#chats.get(feedbackId)?.remove();
    this.#chats.delete(feedbackId);
  }

  /** Shows one of the Chat sheet's views. */
  show(view: View): void {
    this.#view = view;
    this.use();
    this.#render();
  }

  focus(): void {
    if (this.#view === "chat") this.#general?.focusComposer();
  }

  /** Whether any chat holds text that was not sent, which a reload would lose. */
  get hasUnsentText(): boolean {
    return [...this.#chats.values(), ...(this.#general ? [this.#general] : [])].some((chat) => chat.hasUnsentText);
  }

  /** Whether the agent is in the middle of a turn, in any chat: a reload would take its steps and questions off the page. */
  get running(): boolean {
    return [...(this.#client?.getState().turns.values() ?? [])].some((turn) => turn.status === "running" || turn.status === "awaiting-approval");
  }

  /** Stops the client and its event stream; {@link use} starts them again. */
  stop(): void {
    this.#stop();
  }

  #manageAgents(): void {
    this.show("agents");
    this.#options.onManageAgents?.();
  }

  #applyTheme(element: Element): void {
    if (this.#theme === "auto") element.removeAttribute("data-theme");
    else element.setAttribute("data-theme", this.#theme);
  }

  /**
   * Lists the agent's state. The event stream is opened first, so nothing that happens while the listing is read is
   * missed. Only a daemon that said it runs the agent gets here (see {@link use}), so one without is still asked once.
   */
  #refresh(client: IterationClient): void {
    if (this.#config && !this.#socket && !this.#retry) this.#open(this.#config);
    this.#loading = true;
    client.refresh().then(() => {
      if (this.#client !== client) return;
      this.#loading = false;
      this.#setProblem(null);
    }, (error: unknown) => {
      if (this.#client !== client) return;
      this.#loading = false;
      this.#setProblem(agentProblem(error));
    });
  }

  #setProblem(problem: string | null): void {
    if (problem === this.#problem) return;
    this.#problem = problem;
    this.#render();
    this.#options.onChange?.();
  }

  #open(config: DaemonConfig): void {
    let socket: WebSocket;
    try {
      socket = new WebSocket(`${config.url.replace(/^http/, "ws")}${AGENT_EVENTS_PATH}`, webSocketProtocols(config.token));
    } catch {
      return;
    }
    this.#socket = socket;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      // Whatever happened while the stream was closed, or not yet open, is in a fresh listing.
      if (this.#client) this.#refresh(this.#client);
      this.#attempt = 0;
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      for (const listener of [...this.#listeners]) listener(parsed);
    });
    socket.addEventListener("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      const delay = RETRY_DELAYS_MS[Math.min(this.#attempt, RETRY_DELAYS_MS.length - 1)] ?? 1000;
      this.#attempt += 1;
      this.#retry = setTimeout(() => {
        this.#retry = null;
        if (this.#client && this.#config === config) this.#open(config);
      }, delay);
    });
  }

  #stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#client?.dispose();
    this.#client = null;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    const socket = this.#socket;
    this.#socket = null;
    socket?.close(1000);
    this.#attempt = 0;
    this.#problem = null;
    this.#loading = false;
    this.#starting = false;
    for (const chat of this.#chats.values()) chat.client = null;
    if (this.#general) this.#general.client = null;
  }

  #render(): void {
    const problem = this.problem;
    this.#notice.hidden = problem === null;
    this.#notice.textContent = problem ?? "";
    const client = this.#client;
    const usable = client !== null && problem === null;
    this.#head.hidden = !usable;
    this.#body.hidden = !usable;
    this.element.dataset.view = this.#view;
    if (!usable) return;
    this.#back.hidden = this.#view === "chat";
    this.#chatsButton.hidden = this.#newButton.hidden = this.#agentsButton.hidden = this.#view !== "chat";
    if (!this.#general) {
      this.#general = h("devroll-chat", { "data-role": "general-chat" });
      this.#general.alwaysRuns = true;
      this.#general.placeholder = "Ask for a change on this page…  (Enter to send, Shift+Enter for a new line)";
      this.#general.addEventListener("devroll-manage-agents", () => this.#manageAgents());
      const list = h("devroll-thread-list", { "data-role": "agent-threads" });
      list.filter = { kinds: ["chat"] };
      this.#body.append(this.#general, list, h("devroll-agent-homes", { "data-role": "agent-homes-view" }));
      for (const element of this.#body.children) this.#applyTheme(element);
    }
    const [chat, list, homes] = this.#body.children as unknown as [DevrollChat, HTMLElementTagNameMap["devroll-thread-list"], HTMLElementTagNameMap["devroll-agent-homes"]];
    chat.client = list.client = homes.client = client;
    chat.hidden = this.#view !== "chat";
    list.hidden = this.#view !== "threads";
    homes.hidden = this.#view !== "agents";
    list.selectedThreadId = chat.threadId;
  }
}
