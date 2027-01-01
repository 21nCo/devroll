import {
  captureScreenshot, ElementPicker, installCrosshair, labelTarget, RenderSlot, type ScreenshotResult, type TargetLabel,
} from "@devroll/capture";
import { AGENT_FEATURE, MAX_ATTACHMENT_BYTES, SCHEMA_VERSION, type ActiveVariant, type DevState, type FeedbackDraft, type FeedbackStatus, type FeedbackTarget, type SlotState } from "@iterbar/core";
import { batchAnchor, BatchCheckError, planBatch, postedSize, storedCopy, type BatchDraft, type BatchState } from "./batch.js";
import { chooseVariantDraft } from "./choose.js";
import { Composer } from "./composer.js";
import { DaemonConnection, DaemonRequestError, parseDaemonConfig, type ConnectionStatus } from "./connection.js";
import { h, isRendered } from "./dom.js";
import { BarAgent, isAgentAnswer } from "./agent.js";
import { AgentHelp } from "./agent-help.js";
import { AgentRuns } from "./dev/agent-runs.js";
import { DevSheet, readControlsApi } from "./dev/dev-sheet.js";
import { captureDevState } from "./dev/snapshot.js";
import { isApplePlatform, parseDevShortcut, type DevShortcut } from "./dev/shortcut.js";
import {
  afterOtherDraftsTurns, attemptWithoutEvidence, ComposerStore, concernsDrafts, DraftStore, heldElsewhere, holdSent, inDraftsTurn, localId,
  markCopies, removeStoredEvidence, RESTORED_SCREENSHOT_REASON, wasSent, withSentAttempts, type DepartedDraft, type StoredDraft,
} from "./draft-persistence.js";
import { DraftTray, type DraftView } from "./drafts.js";
import { EvidenceCapture } from "./evidence/capture.js";
import { pageEvidence, type EvidenceSnapshot } from "./evidence/recorder.js";
import { draftEvidenceText } from "./evidence/view.js";
import { registerBarFonts } from "./fonts.js";
import { icon, logoMark } from "./icons.js";
import {
  anchorPopover,
  BAR_MARGIN_PX,
  barStateStorageKey,
  describePosition,
  formatBarState,
  leftForPosition,
  parseBarState,
  positionForKey,
  positionForLeft,
  toolbarLeft,
  type BarState,
  type PanelName,
} from "./position.js";
import { reportPageUrl, SlotsPanel } from "./slots.js";
import { applyBarStyles } from "./theme.js";
import { ReloadHold } from "./reload-hold.js";
import { describeTarget, labelElement, readActiveVariants } from "./target.js";
import { PinLayer } from "./pins.js";
import { SettingsPanel, type DevServerLink } from "./settings.js";
import { ThreadsPanel } from "./threads.js";
import { UpdateNotice } from "./update-notice.js";

/** The first pause before a batch size the daemon could not record is tried again; it doubles up to the maximum. */
const SIZE_RETRY_MS = 5_000;
const MAX_SIZE_RETRY_MS = 60_000;

/** The bar's tag name. */
export const BAR_TAG = "iterbar-bar";

/** Dispatched on the bar (bubbling, composed) when comment mode turns on or off; `detail.active` is the new state. */
export const COMMENT_MODE_EVENT = "iterbar-comment-mode";

export interface CommentModeEventDetail {
  readonly active: boolean;
}

/**
 * The bar's draft tray. A draft whose evidence was removed here but not everywhere keeps the button that removes it, so its
 * view has evidence; its line says what this tab sends, which is none.
 */
class BarDraftTray extends DraftTray {
  override refreshEvidence(drafts?: readonly DraftView[]): void {
    super.refreshEvidence(drafts);
    for (const row of this.element.querySelectorAll(".draft")) {
      const line = row.querySelector("[data-role=draft-evidence]");
      if (line && row.querySelector(".composer-error")?.textContent === EVIDENCE_STUCK) line.textContent = draftEvidenceText(null, 0);
    }
  }
}

/** Most drafts the tray holds at once. */
const MAX_DRAFTS = 100;

/** How long the bar waits before it tries again to store that a draft was sent, when the browser's storage refused it. */
const SENT_RETRY_MS = 3000;

/** What a draft says when its evidence was removed but a stored list that has it could not be written. */
const EVIDENCE_STUCK = "Evidence not removed everywhere: the browser's storage refused the change, so another tab may still send it. This tab sends the draft without it. Press Remove evidence to try again.";

/** Delay that coalesces bursts of registry changes into one slot report. */
const REPORT_DELAY_MS = 150;

/** How often the bar checks for a changed page URL where the Navigation API is unavailable. */
const URL_POLL_MS = 1000;

/** The Navigation API, where the browser has it; it reports `pushState`, `replaceState` and traversals. */
interface NavigationTarget {
  addEventListener(type: "currententrychange", listener: () => void): void;
  removeEventListener(type: "currententrychange", listener: () => void): void;
}

const STATUS_TEXT: Readonly<Record<ConnectionStatus["kind"], string>> = {
  unconfigured: "Offline",
  invalid: "Offline",
  connecting: "Connecting…",
  connected: "Connected",
  retrying: "Reconnecting…",
  unauthorized: "Token rejected",
};

/**
 * What each connection state means, for the status's tooltip. "Connected" is the bar's link to the project's Iterbar
 * daemon (the one the dev server starts or finds); agents reach the same daemon on their own, through `iterbar mcp`.
 */
const STATUS_DETAIL: Readonly<Record<ConnectionStatus["kind"], string>> = {
  unconfigured: "Offline: comments stay as drafts. The page has no Iterbar daemon; start the dev server with the Iterbar plugin.",
  invalid: "Offline: comments stay as drafts. The bar was given a daemon address it cannot use.",
  connecting: "Connecting to the project's Iterbar daemon…",
  connected: "Connected to Iterbar: comments are saved for your coding agent.",
  retrying: "Reconnecting to the Iterbar daemon. Comments stay as drafts until it is back.",
  unauthorized: "The Iterbar daemon refused the bar's token. Reload the page.",
};

const PANEL_TITLES: Readonly<Record<PanelName, string>> = {
  inbox: "Inbox", drafts: "Drafts", variants: "Variants", dev: "Dev controls", settings: "Iterbar settings", agent: "Set up your agent",
  chat: "Chat with an agent",
};

/** The Variants popover's smallest width; the toolbar widens to it while the popover is open. */
const VARIANTS_MIN_WIDTH_PX = 340;
const PANEL_GAP_PX = 8;
/** Leave this much of a panel's scrolling content, below its header and fixed controls, when a long notice also shows. */
const NOTICE_PANEL_BODY_PX = 64;

/**
 * A daemon as the bar identifies it: its origin and token as parsed, so a URL written differently is the same daemon;
 * a configuration that does not parse is identified as given.
 */
function connectionKey(daemonUrl: string | null, token: string | null): string {
  const parsed = parseDaemonConfig(daemonUrl, token);
  return JSON.stringify(parsed.ok ? [parsed.config.url, parsed.config.token] : [daemonUrl, token]);
}

/** Hovering a control shows its tooltip after this delay; keyboard focus shows it at once. */
const TOOLTIP_DELAY_MS = 400;

/** The platform's name for the Ctrl or Cmd modifier, for tooltips. */
function modKey(): string {
  const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? "";
  return /mac|iphone|ipad/iu.test(platform) ? "⌘" : "Ctrl";
}

/** Gives a control its tooltip: a short label, an optional shortcut and an optional line that explains it. */
function tip(element: HTMLElement, label: string, keys?: string | null, detail?: string | null): void {
  element.dataset.tip = label;
  if (keys) element.dataset.tipKeys = keys;
  else delete element.dataset.tipKeys;
  if (detail) element.dataset.tipDetail = detail;
  else delete element.dataset.tipDetail;
}

/** Ctrl+. or Cmd+. toggles the full toolbar; Alt+Shift+I, the earlier shortcut, still does. */
function isToggleShortcut(event: KeyboardEvent): boolean {
  if (event.key === "." && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) return true;
  // `code`, not `key`: with Alt held, macOS turns the I key into another character.
  return event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === "KeyI";
}

const DEFAULT_COMMENT_SHORTCUT = "c";
const COMMENT_SHORTCUT_LETTER = /^\p{L}$/u;

/** The built-in elements that may host a shadow root (`attachShadow`). */
const SHADOW_HOSTS = new Set([
  "article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav",
  "p", "section", "span",
]);

/**
 * Whether a key typed at `target` may be text entry, which shortcuts must leave alone. A custom element whose shadow
 * root is closed hides what has focus inside it, so it counts as text entry too.
 */
function isTextEntry(target: EventTarget | undefined): boolean {
  if (!(target instanceof Element)) return false;
  // Focus inside a closed shadow root shows as its host, a custom element or a built-in one such as a <div>. So a
  // focused custom element with no readable shadow root may hold a field, tabindex or not, and so may a built-in
  // element that can host a shadow root and has no tabindex. Other elements (a dialog, a list item, media) cannot host
  // one, so their focus is their own. A shortcut never takes a keystroke that might be typing; the toolbar's buttons
  // still work.
  if (target.localName !== BAR_TAG && target.shadowRoot === null && target.matches(":focus")) {
    if (target.localName.includes("-")) return true;
    // Only these built-in elements can host a shadow root. One focused without a tabindex may hold focus through its
    // shadow tree. (A scroll container the keyboard focused to scroll it looks the same; it gives up the shortcuts.)
    if (SHADOW_HOSTS.has(target.localName) && !target.hasAttribute("tabindex")) return true;
  }
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.localName === "textarea" || target.localName === "select") return true;
  if (target.localName !== "input") return false;
  return !["button", "checkbox", "radio", "range", "color", "file", "image", "reset", "submit"].includes((target as HTMLInputElement).type);
}

/** Whether a key typed at one of the bar's own elements is text entry, which must never reach the page's shortcuts. */
function isOwnTextEntry(target: EventTarget | undefined): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.localName === "textarea" || target.localName === "select") return true;
  if (target.localName !== "input") return false;
  return !["button", "checkbox", "radio", "range", "color", "file", "image", "reset", "submit"].includes((target as HTMLInputElement).type);
}

/** Pointer travel, in CSS pixels, after which a press on the logo moves the toolbar instead of clicking it. */
const DRAG_THRESHOLD_PX = 4;

function readStoredState(project: string | null): BarState {
  try {
    // A project with nothing stored yet starts from the origin's state, which a bar without a project kept.
    const stored = localStorage.getItem(barStateStorageKey(project))
      ?? (project ? localStorage.getItem(barStateStorageKey(null)) : null);
    return parseBarState(stored);
  } catch {
    return parseBarState(null);
  }
}

/**
 * Puts `text` on the clipboard: the Clipboard API, or, where it is missing (a page that is not a secure context), a
 * selected text area and the copy command. That text area lives in `container`, inside the bar's shadow root, so page
 * styles and focus handling never see it, and focus goes back to where it was in `root`.
 */
async function copyText(text: string, root: ShadowRoot, container: Element): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Falls back below.
    }
  }
  const focused = root.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.tabIndex = -1;
  area.className = "copy-buffer";
  container.append(area);
  let copied: boolean;
  try {
    area.select();
    copied = document.execCommand("copy");
  } finally {
    area.remove();
    focused?.focus();
  }
  if (!copied) throw new Error("The browser refused to copy");
}

/** The page's dev controls API, or `null` when it has none or reading it throws. */
function safeControlsApi() {
  try {
    return readControlsApi();
  } catch {
    return null;
  }
}

// Lets the module load where there is no DOM (a server render importing it by accident); defining the element
// still needs a browser.
const ElementBase: typeof HTMLElement = (globalThis as { HTMLElement?: typeof HTMLElement }).HTMLElement
  ?? (class {} as unknown as typeof HTMLElement);

/** A picked element, described when it was picked so the comment matches what the user saw. */
interface DraftPick {
  /** `null` for one restored after a reload whose element was not found (the pins find a restored draft's by its target). */
  element: Element | null;
  readonly target: FeedbackTarget | null;
  readonly label: TargetLabel;
  /** The page URL as slot reports file it, or `null` for a page the contract cannot name (such as `file:`). */
  readonly pageUrl: string | null;
  readonly activeVariants: readonly ActiveVariant[];
  /** The page's dev controls and latest runs at the pick; `undefined` when the page has none. */
  readonly devState: DevState | undefined;
  /** Started at the pick, so it shows what was picked; it never rejects. */
  readonly screenshot: Promise<ScreenshotResult>;
  /**
   * Aborted when the pick is replaced, cancelled or left (or its draft removed): a screenshot still being taken for it
   * stops, and so does its evidence.
   */
  readonly withdraw: AbortController;
}

/** The pick the composer is open on. */
interface Pick extends DraftPick {
  /** Sent with the comment as it is now, so a retry of a send that got no answer files it once; a change makes a new one. */
  attemptId: string;
  /** It was sent as it is now, and is not known to have arrived. */
  tried: boolean;
  /** Restored after a reload: its element is looked for again whenever the page changes. */
  readonly restored: boolean;
}

/** The pick of a stored comment. What was taken at the pick is gone with the page it was made in. */
function restoredPick(stored: StoredDraft): DraftPick {
  return {
    element: null,
    target: stored.target,
    label: labelTarget(stored.target) ?? { name: "Element", source: null, sourcePath: null, selector: null },
    pageUrl: stored.pageUrl,
    activeVariants: stored.activeVariants,
    devState: undefined,
    screenshot: Promise.resolve({ ok: false, reason: RESTORED_SCREENSHOT_REASON }),
    withdraw: new AbortController(),
  };
}

/** A comment in the draft tray, kept until Send all and stored in the browser; its batch fields are described on {@link BatchDraft}. */
interface Draft extends BatchDraft {
  /** Changes only when another tab's text takes over the id (see #keepConflicts). */
  id: string;
  /**
   * Sent with every send of the draft as it is now, so the daemon files it once even if a resend overtakes a send still
   * arriving. An edit, or removing its evidence, makes a new attempt: the changed comment is filed, as a copy.
   */
  attemptId: string;
  readonly pick: DraftPick;
  text: string;
  state: DraftView["state"];
  error: string | null;
  /**
   * Whether it goes with evidence: the window opens when Send all is pressed (see #sendAll). `false` once the user
   * removed it, or turned the bar's evidence off.
   */
  evidence: boolean;
  /** The stored revisions of it that edits replaced; none when missing. */
  superseded?: readonly string[];
  /** It as last posted, until the daemon is known to have it: another tab's later revision may have the same wording. */
  posted?: DepartedDraft;
}

/**
 * `<iterbar-bar>`: the Iterbar dev bar, a toolbar docked at the bottom of the page. Give it the daemon's URL and token
 * through the `daemonUrl` and `token` properties (or the `daemon-url` and `token` attributes); without them it still
 * switches slots, but shows no feedback. Everything it renders lives in its shadow root.
 *
 * Collapsed it shows only the Iterbar logo; clicking the logo (or Ctrl/Cmd+.) expands it, and dragging the logo moves
 * it along the bottom edge. C enters comment mode. The inbox, draft tray and variants open as a panel above it.
 */
export class IterbarBarElement extends ElementBase {
  static get observedAttributes(): string[] {
    return ["daemon-url", "token", "project", "comment-shortcut"];
  }

  readonly #root: ShadowRoot;
  readonly #dock: HTMLDivElement;
  readonly #panel: HTMLDivElement;
  readonly #panelTitle = h("h2", { class: "panel-title", id: "iterbar-panel-title" });
  readonly #panelClose = h("button", { type: "button", class: "icon", "data-role": "panel-close", "aria-label": "Close panel", title: "Close (Esc)" }, icon("close"));
  /** The connection's label, at the top of the help sheet. */
  readonly #status = h("span", { class: "status-label", role: "status", "data-role": "status" });
  /** The connection's colour, next to its label. */
  readonly #statusDot = h("span", { class: "status-dot", "aria-hidden": "true", "data-role": "status-dot" });
  /** What the connection state means. */
  readonly #statusExplain = h("p", { class: "muted connection-explain", "data-role": "status-explain" });
  /** The connection, at the top of the help sheet: its dot, label and what they mean, and any detail. */
  readonly #connectionBox = h("div", { class: "connection", "data-role": "connection" },
    h("div", { class: "connection-head" }, this.#statusDot, this.#status), this.#statusExplain);
  /** Iterbar's settings, between Comment and Help in the toolbar's icon group. */
  readonly #settingsButton = h("button", {
    type: "button", class: "tool tool-icon", "data-role": "settings-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
    "aria-label": "Settings",
  }, icon("settings"));
  /** The chat with the built-in agent, after Comment in the toolbar's icon group. */
  readonly #chatButton = h("button", {
    type: "button", class: "tool tool-icon", "data-role": "chat-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
    "aria-label": "Chat with an agent", hidden: true,
  }, icon("agent"));
  /** The built-in agent: its client, the chat of each feedback thread, and the Chat sheet. */
  readonly #agent = new BarAgent({
    onChange: () => {
      this.#threads?.syncAgent();
      this.#syncChatButton();
    },
    onHideFocusedChat: () => this.#logo.focus(),
    onManageAgents: () => this.#openPanel("chat", false),
  });
  /** The help button, last in the toolbar's icon group: the setup sheet, with the connection at its top. */
  readonly #helpButton = h("button", {
    type: "button", class: "tool tool-icon help", "data-role": "help-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
  }, icon("help"));
  /**
   * The Iterbar logo: the whole toolbar while it is collapsed. Clicking it (Enter, Space) expands or collapses the
   * toolbar; dragging it (or the arrow keys, Home and End on it) moves the toolbar along the bottom edge.
   */
  readonly #logo = h("button", {
    type: "button", class: "logo", "data-role": "logo", "aria-controls": "iterbar-toolbar",
    "aria-keyshortcuts": "Control+. Meta+. ArrowLeft ArrowRight Home End",
  }, logoMark());
  readonly #tooltip = h("div", { class: "tooltip", role: "tooltip", id: "iterbar-tooltip", "data-role": "tooltip", hidden: true });
  #tooltipFor: HTMLElement | null = null;
  #deliveryClock: ReturnType<typeof setInterval> | null = null;
  #tooltipTimer: ReturnType<typeof setTimeout> | null = null;
  /** A press on the logo: a drag once it travels past {@link DRAG_THRESHOLD_PX}, otherwise a click. */
  #drag: { pointerId: number; startX: number; startLeft: number; logoWidth: number; moved: boolean } | null = null;
  /** A drag just ended on the logo: the click its release makes must not expand or collapse the toolbar. */
  #swallowLogoClick = false;
  #project: string | null = null;
  #pendingPinReveal: { panel: "inbox" | "drafts"; id: string } | null = null;
  /**
   * Batch sizes to record with the daemon (batch id to size): kept until a size update succeeds, and retried after a
   * pause and at the next Send all. Kept across a daemon switch, as drafts keep their batch: a store without the batch
   * answers `not_found`, which ends the update.
   */
  #pendingSizes = new Map<string, number>();
  #sizeRetry: ReturnType<typeof setTimeout> | null = null;
  /** The size update in flight, if any. */
  #sizeRun: Promise<void> | null = null;
  #sizeDelay = SIZE_RETRY_MS;
  #heightObserver: ResizeObserver | null = null;
  readonly #detail = h("p", { class: "detail", "data-role": "status-detail", hidden: true });
  readonly #announcer = h("div", { class: "sr-only", "aria-live": "polite", "data-role": "announce" });
  readonly #noticeAnnouncer = h("div", { class: "sr-only", "aria-live": "polite", "data-role": "announce-update" });
  #commentShortcut = DEFAULT_COMMENT_SHORTCUT;
  #commentShortcutPattern: RegExp | null = null;
  readonly #comment = h("button", {
    type: "button", class: "tool tool-icon", "data-role": "comment", "aria-pressed": "false", "aria-label": "Comment",
  }, icon("comment"));
  /** The inbox and the draft tray share one button and one sheet, switched by the tabs at the sheet's top. */
  readonly #inboxButton = h("button", {
    type: "button", class: "tool", "data-role": "inbox-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
    "aria-label": "Inbox",
  }, icon("inbox"), h("span", { class: "tool-label", "aria-hidden": "true" }, "Inbox"));
  readonly #openCount = h("span", { class: "count", "data-role": "open-count", hidden: true });
  /** Drafts not sent yet, next to the open count, dashed like a draft's pin. */
  readonly #draftCount = h("span", { class: "count draft-count", "data-role": "draft-count", hidden: true });
  readonly #inboxTabCount = h("span", { class: "tab-count", "data-role": "inbox-tab-count" });
  readonly #draftsTabCount = h("span", { class: "tab-count", "data-role": "drafts-tab-count" });
  readonly #inboxTab = h("button", {
    type: "button", class: "segment", role: "tab", "data-role": "inbox-tab", "aria-selected": "false", "aria-controls": "iterbar-panel-body",
  }, "Inbox", this.#inboxTabCount);
  readonly #draftsTab = h("button", {
    type: "button", class: "segment", role: "tab", "data-role": "drafts-tab", "aria-selected": "false", "aria-controls": "iterbar-panel-body",
  }, "Drafts", this.#draftsTabCount);
  /** Inbox | Drafts, at the top of their shared sheet. */
  readonly #tabs = h("div", { class: "segmented", role: "tablist", "aria-label": "Inbox or drafts", "data-role": "inbox-tabs" },
    this.#inboxTab, this.#draftsTab);
  readonly #variantsButton = h("button", {
    type: "button", class: "tool", "data-role": "variants-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
    "aria-label": "Variants",
  }, icon("layers"), h("span", { class: "tool-label", "aria-hidden": "true" }, "Variants"));
  readonly #slotCount = h("span", { class: "count", "data-role": "slot-count", hidden: true });
  /** The page's dev controls: shown only while the page has some. */
  readonly #devButton = h("button", {
    type: "button", class: "tool", "data-role": "dev-toggle", "aria-expanded": "false", "aria-controls": "iterbar-panel",
    "aria-label": "Dev controls", hidden: true,
  }, icon("dev"), h("span", { class: "tool-label", "aria-hidden": "true" }, "Dev"));
  readonly #dev: DevSheet;
  /** Agents' control requests relayed by the daemon, answered through the page's controls. */
  readonly #agentRuns: AgentRuns;
  /** The Dev sheet's key combination from the project's controls config, read once the page's controls are found. */
  #devShortcut: DevShortcut | null = null;
  /** Whether the page has had dev controls since the bar was mounted. */
  #devSeen = false;
  /** Inherits the page's effective `zoom`, which the bar cancels; see {@link #fitZoom}. */
  readonly #zoomProbe = h("span", { class: "zoom-probe", "aria-hidden": "true" });
  #zoomObserver: ResizeObserver | null = null;
  readonly #slots: SlotsPanel;
  readonly #pins: PinLayer;
  readonly #threads: ThreadsPanel;
  readonly #tray: BarDraftTray;
  readonly #agentHelp: AgentHelp;
  readonly #settings: SettingsPanel;
  /** The dev server that mounted the bar (the Iterbar Vite plugin), when one did. */
  #devServer: DevServerLink | null = null;
  #connectionKind: ConnectionStatus["kind"] = "unconfigured";
  readonly #composer = new Composer({
    onSend: (text) => void this.#send(text),
    onDraft: (text) => this.#addDraft(text),
    onChange: () => this.#composerChanged(),
    onCancel: () => this.#cancelPick(),
    recentEvidence: () => pageEvidence().recentCount(),
  });
  readonly #picker: ElementPicker;
  /** Lets one of this bar's screenshot captures render at a time. */
  readonly #renderSlot = new RenderSlot();
  #pick: Pick | null = null;
  /** The pick whose comment is being sent; another element cannot be picked meanwhile. */
  #sendingPick: Pick | null = null;
  /**
   * The pick whose comment has been posted to the daemon and not yet answered. It can no longer be withdrawn, so
   * Cancel is disabled and leaving comment mode keeps the composer open, saying "Sending…", until the answer.
   */
  #postingPick: Pick | null = null;
  #drafts: Draft[] = [];
  /** Where the tray is stored; `null` until the bar is first in the document. */
  #draftStore: DraftStore | null = null;
  /** Where the composer's comment is stored; `null` until the bar is first in the document. */
  #composerStore: ComposerStore | null = null;
  /** The composer's comment is stored as it is now. */
  #composerSaved = true;
  /** The properties set before the bar was upgraded have been applied, so its drafts can be restored. */
  #ready = false;
  /** The stores of the projects the bar had before, until the tray has been stored with the current one. */
  #movingFrom: DraftStore[] = [];
  /**
   * The drafts, by id, whose evidence was removed here, or seen to be removed by another tab. Kept when they leave the
   * tray: another tab's text of one may still be stored, or come from another project, and goes without evidence too.
   */
  readonly #evidenceRemoved = new Set<string>();
  /**
   * By the id of a text kept as a draft of its own, the id of the draft it was a text of, until the tray is stored: no store
   * knows the new id before that, and evidence another tab removes from that draft meanwhile is off for this text too.
   */
  readonly #keptFrom = new Map<string, string>();
  /** The kept texts, by id, that left the tray as their edit was cancelled: one another tab changed by then stays stored. */
  readonly #cancelled = new Set<string>();
  /** The stores of projects the tray has left that refused to let go of its drafts, or to take the mark of one sent or removed here. */
  #owing: DraftStore[] = [];
  /** The drafts, by id, that were sent or removed here, with their text: each leaves a mark in the stored list, for the other tabs. */
  readonly #left = new Map<string, DepartedDraft>();
  /** The drafts that were sent here. */
  readonly #sent: DepartedDraft[] = [];
  /** For each unmarked departure in {@link #sent}, what stops telling the other tabs of it. See {@link holdSent}. */
  readonly #sentHolds = new Map<DepartedDraft, () => void>();
  /** Set while storage refuses to take a draft that was sent, or its evidence, out: another tab could send it again. */
  #sentRetry: ReturnType<typeof setTimeout> | null = null;
  /**
   * The tray was last stored as it was then, whole, and so was what left it; not when another tab's text was in the way, or
   * there was no room.
   */
  #traySaved = true;
  /** The drafts, by id, whose evidence was removed here while a stored list that has it could not be written. */
  #evidenceStuck: ReadonlySet<string> = new Set();
  /** The projects the bar was given whose stored drafts are not in the tray yet, in order. */
  readonly #moves: {
    readonly project: string | null;
    /** The text, by id, of each draft that was in the tray then. */
    readonly held: ReadonlyMap<string, string>;
    /** The ones of `held` that were removed or sent here since. */
    readonly removed: Set<string>;
    /** Evidence was on then and has not been turned off since; otherwise its drafts are restored without. */
    evidence: boolean;
  }[] = [];
  /** What waits for this tab's turn to read and write the stored trays, in the order it was asked for. */
  readonly #waitingWork = new Set<() => void>();
  /** Work on the stored trays is running, so what it calls belongs to the same turn. */
  #hasTurn = false;
  /**
   * Each batch not yet fully sent: its size as last posted, the places it gave out, and the comments the daemon stored.
   * A retry keeps the indexes it gave and numbers drafts new to the batch after them. Kept across a change of daemon:
   * whether a batch goes on is decided from the store's records at the next Send all (see planBatch).
   */
  readonly #batches = new Map<string, BatchState>();
  #sendingBatch = false;
  #batchError: string | null = null;
  readonly #reloadHold = new ReloadHold({
    state: () => ({
      composerOpen: this.#composer.open,
      composerText: this.#composer.text,
      drafts: this.#drafts.length,
      posting: this.#postingPick !== null,
      sendingBatch: this.#sendingBatch,
      agentText: this.#agent.hasUnsentText,
      agentRunning: this.#agent.running,
    }),
    onShow: () => {
      this.#logo.parentElement!.append(this.#reloadHold.chip);
      this.#announce("Update ready. Reload the page from the Iterbar toolbar when you are done.");
      // The chip makes the toolbar wider, or a row taller, which the composer keeps clear of.
      this.#layout();
      if (this.#composer.open) this.#queuePlaceComposer();
    },
  });
  /** An agent's "Update coming" notice, after the toolbar's tools and before the chip of a held reload. */
  readonly #updateNotice = new UpdateNotice((text) => {
    this.#noticeAnnouncer.textContent = text;
    if (text === null) this.#updateNotice.element.remove();
    else {
      if (this.#reloadHold.waiting) this.#reloadHold.chip.before(this.#updateNotice.element);
      else this.#logo.parentElement!.append(this.#updateNotice.element);
    }
    this.#layout();
    if (this.#composer.open) this.#queuePlaceComposer();
  });
  #daemonUrl: string | null = null;
  #token: string | null = null;
  #connection: DaemonConnection | null = null;
  /** The daemon URL and token `#connection` was opened with. */
  #connectionKey: string | null = null;
  #reconnectQueued = false;
  #state: BarState = parseBarState(null);
  /** An `expanded` assigned while disconnected, applied over the stored state on the next connection. */
  #pendingExpanded: boolean | undefined;
  #commentMode = false;
  #removeCrosshair: (() => void) | null = null;
  #slotsForReport: readonly SlotState[] | null = null;
  #reportTimer: ReturnType<typeof setTimeout> | null = null;
  /** The page URL of the last slot report, so a single-page navigation that keeps the slots is reported too. */
  #reportedUrl: string | null = null;
  #urlPoll: ReturnType<typeof setInterval> | null = null;
  #composerFrame: number | null = null;
  #composerObserver: ResizeObserver | null = null;
  /** Releases this bar's use of the page's evidence collectors; set while the bar is in the document. */
  #releaseEvidence: (() => void) | null = null;
  #evidence = false;
  /** The evidence of the comment Send is sending on its own, while it is being collected. */
  #sendEvidence: EvidenceCapture | null = null;
  /** The evidence of the batch Send all is sending, from when it was pressed, and the drafts it sends. */
  #batchEvidence: { readonly capture: EvidenceCapture; readonly drafts: ReadonlySet<Draft> } | null = null;

  constructor() {
    super();
    this.#composer.evidence.setEnabled(this.#evidence);
    this.#root = this.attachShadow({ mode: "open" });
    applyBarStyles(this.#root);
    registerBarFonts();
    this.#slots = new SlotsPanel({
      onSlots: (slots) => this.#onSlots(slots),
      listPages: () => (this.#connection ? this.#connection.listSlots() : Promise.resolve(null)),
      choose: {
        send: (choice, note, pageUrl) => this.#sendChoice(choice, note, pageUrl),
        pageUrl: () => (/^https?:$/.test(location.protocol) ? reportPageUrl(location.href) : null),
      },
    });
    this.#threads = new ThreadsPanel({
      onChange: () => {
        this.#renderCounts();
        this.#pins?.update(this.#threads.threads, this.#threads.supportsDelivery);
      },
      onFilter: (filter) => this.#saveState({ ...this.#state, filter }),
      onStatus: (ids, status) => this.#setStatuses(ids, status),
      onReply: (id, text) => this.#reply(id, text),
      onDelete: (ids) => this.#deleteThreads(ids),
      announce: (text) => this.#announce(text),
      onNeedListing: () => this.#connection?.refresh(),
      agent: {
        available: () => this.#agent.available,
        ready: () => this.#agent.ready,
        chat: (feedback) => this.#agent.chat(feedback),
        answered: (feedbackId, reply) => isAgentAnswer(reply, this.#agent.thread(feedbackId)),
        problem: () => this.#agent.problem,
        hand: (feedbackId, on) => {
          if (!this.#connection) return Promise.reject(new Error("The bar is not connected to the daemon."));
          // The answer is not merged, for the reason #setStatuses gives: the daemon announces the change on the stream.
          return this.#connection.setBarAgent(feedbackId, on);
        },
      },
    });
    this.#tray = new BarDraftTray({
      onSendAll: () => void this.#sendAll(),
      // Only a draft being edited shows Cancel, and it has no Remove: this is then the cancelled edit of a kept text.
      onRemove: (id) => this.#removeDraft(id, this.#tray.element.querySelector(`[data-draft-id="${CSS.escape(id)}"] [data-role=draft-cancel]`) !== null),
      onRemoveEvidence: (id) => this.#removeDraftEvidence(id),
      recentEvidence: () => pageEvidence().recentCount(),
      onBeforeEdit: () => this.#syncDrafts(),
      onEdit: (id, text) => this.#editDraft(id, text),
      onHighlight: (id) => this.#picker.mark(id === null ? null : this.#pins.draftElement(id)),
      onAgentHelp: () => this.#openPanel("agent", true),
    });
    this.#agentRuns = new AgentRuns({
      send: (message) => this.#connection?.sendPageMessage(message) ?? false,
      pageUrl: () => (/^https?:$/.test(location.protocol) ? reportPageUrl(location.href) : null),
      // A hash route registers anew; a variant switch (the `iterbar` query parameter) is no navigation.
      location: () => (/^https?:$/.test(location.protocol) ? `${reportPageUrl(location.href) ?? ""}${location.hash}` : null),
      onRun: () => this.#dev.refresh(),
    });
    this.#dev = new DevSheet({
      agentRuns: this.#agentRuns,
      onChange: (count) => this.#onDevControls(count),
      announce: (text) => this.#announce(text),
      focusFallback: () => {
        this.#panelClose.focus();
        return this.#panelClose;
      },
    });
    this.#agentHelp = new AgentHelp({
      copy: (text) => copyText(text, this.#root, this.#panel),
      onAgent: (agent) => this.#saveState({ ...this.#state, agent }),
    });
    this.#settings = new SettingsPanel({
      onChange: (change) => this.#saveState({ ...this.#state, ...change }),
      daemonInfo: () => this.#requireConnection().info(),
      stopDaemon: () => this.#stopDaemon(),
      startDaemon: (current) => this.#startDaemon(current),
      restartDaemon: async (current) => {
        // The dev server and project the restart began with: set up again for another one meanwhile, it stops there.
        const dev = this.#devServer;
        const project = this.#project;
        const key = connectionKey(this.#daemonUrl, this.#token);
        await this.#stopDaemon();
        if (!current() || this.#devServer !== dev || this.#project !== project || connectionKey(this.#daemonUrl, this.#token) !== key) {
          throw new Error("The bar was set up again meanwhile; nothing was started.");
        }
        await this.#startDaemon(current);
      },
      deleteAll: () => this.#requireConnection().deleteAll(),
      clearDrafts: () => {
        if (this.#sendingBatch) return 0;
        const before = this.#drafts.length;
        for (const draft of [...this.#drafts]) this.#removeDraft(draft.id);
        return before - this.#drafts.length;
      },
      openSetup: () => this.#openPanel("agent", true),
      copy: (text) => copyText(text, this.#root, this.#panel),
    });
    this.#inboxButton.append(this.#openCount, this.#draftCount);
    this.#variantsButton.append(this.#slotCount);
    this.#panel = h("div", {
      class: "panel", id: "iterbar-panel", role: "region", "aria-labelledby": "iterbar-panel-title", "data-role": "panel", hidden: true,
    },
    h("div", { class: "panel-header" }, this.#panelTitle, this.#tabs, this.#panelClose),
    h("div", { class: "panel-body", id: "iterbar-panel-body" }, this.#connectionBox, this.#tray.element, this.#threads.element, this.#slots.element, this.#dev.element, this.#settings.element, this.#agentHelp.element, this.#agent.element));
    this.#connectionBox.append(this.#detail);
    const toolbar = h("div", { class: "toolbar", id: "iterbar-toolbar", role: "group", "aria-label": "Iterbar toolbar" },
      // The logo comes first and stays where it is when the toolbar expands (see #layout); the rest grows away from it.
      // Two groups: the icon-only tools next to the logo, then the labelled sheets and popover, whose counts and the
      // Dev button (shown only with dev controls) change their width at the toolbar's far end, where only an agent's
      // notice and the chip of a held reload follow, once there is one (see #updateNotice and #reloadHold).
      this.#logo, this.#comment, this.#chatButton, this.#settingsButton, this.#helpButton,
      h("span", { class: "divider", "aria-hidden": "true" }),
      this.#inboxButton, this.#variantsButton, this.#devButton);
    this.#dock = h("div", { class: "dock bar", role: "region", "aria-label": "Iterbar", popover: "manual" }, toolbar, this.#panel, this.#tooltip);
    const mod = modKey();
    this.#updateCommentShortcut();
    tip(this.#variantsButton, "Variants", null, "Switch between the variants of each slot on this page");
    tip(this.#reloadHold.chip, "Reload the page", null, "The dev server has an update that needs a reload. Iterbar held it so it does not interrupt your comments.");
    tip(this.#settingsButton, "Settings", null, "The daemon, updates, the toolbar and this project's Iterbar data");
    tip(this.#chatButton, "Chat with an agent", null, "Ask Claude Code or Codex on your machine for a change, without leaving the page");
    this.#toggleKeys = `${mod} .`;
    this.#pins = new PinLayer({
      container: this.#root,
      host: this,
      pageUrl: () => (/^https?:$/.test(location.protocol) ? reportPageUrl(location.href) : null),
      // Pins never sit on the toolbar or an open panel, so they never take a click meant for the bar.
      avoid: () => [this.#logo.parentElement!, this.#panel]
        .filter((element) => !element.hidden && isRendered(element))
        .map((element) => element.getBoundingClientRect()),
      onOpen: (ids) => {
        this.#pendingPinReveal = { panel: "inbox", id: ids[0]! };
        this.#openPanel("inbox", false);
      },
      onOpenDraft: (ids) => {
        this.#pendingPinReveal = { panel: "drafts", id: ids[0]! };
        this.#openPanel("drafts", false);
      },
      onDraftElements: () => this.#refreshDraftEvidence(),
      onResolve: () => this.#findRestoredPick(),
      onPlace: () => {
        if (this.#tooltipFor?.dataset.role === "pin") this.#showTooltip(this.#tooltipFor);
      },
    });
    this.#root.append(this.#zoomProbe, this.#dock, this.#composer.element, this.#announcer, this.#noticeAnnouncer);
    this.#picker = new ElementPicker({
      host: this,
      container: this.#root,
      onPick: (element) => this.#onPick(element),
      onEscape: (event) => {
        // Cancel a focused edit before the page's capture listeners can consume Escape.
        if (!this.#tray.cancelEditFrom(event.composedPath()[0])) this.commentMode = false;
        return true;
      },
    });

    this.#logo.addEventListener("click", (event) => {
      if (this.#swallowLogoClick) {
        this.#swallowLogoClick = false;
        event.preventDefault();
        return;
      }
      this.#setExpanded(!this.#state.expanded);
    });
    this.#helpButton.addEventListener("click", () => this.#togglePanel("agent"));
    this.#settingsButton.addEventListener("click", () => this.#togglePanel("settings"));
    this.#chatButton.addEventListener("click", () => {
      this.#togglePanel("chat");
      if (this.#shownPanel === "chat") this.#agent.focus();
    });
    this.#logo.addEventListener("pointerdown", (event) => this.#startDrag(event));
    this.#logo.addEventListener("pointermove", (event) => this.#moveDrag(event));
    this.#logo.addEventListener("pointerup", (event) => this.#endDrag(event, true));
    this.#logo.addEventListener("pointercancel", (event) => this.#endDrag(event, false));
    this.#logo.addEventListener("lostpointercapture", (event) => this.#endDrag(event, true));
    this.#logo.addEventListener("keydown", (event) => this.#moveWithKey(event));
    // Keys typed into the bar's own fields (the composer, a draft being edited, the slot list) are the user's text:
    // they stop at the bar, so the page's shortcuts never see them. The bar's own shortcuts, listening on the window in
    // the capture phase, skip text entry themselves.
    for (const type of ["keydown", "keyup", "keypress"] as const) {
      this.#root.addEventListener(type, (event) => {
        if (isOwnTextEntry(event.composedPath()[0])) event.stopPropagation();
      });
    }
    this.#root.addEventListener("pointerover", (event) => this.#onTipEnter(event, false));
    this.#root.addEventListener("pointerout", (event) => this.#onTipLeave(event));
    this.#root.addEventListener("focusin", (event) => this.#onTipEnter(event, true));
    this.#root.addEventListener("focusout", (event) => this.#onTipLeave(event));
    this.#root.addEventListener("pointerdown", () => this.#hideTooltip(), true);
    this.#comment.addEventListener("click", () => {
      this.commentMode = !this.#commentMode;
    });
    this.#inboxButton.addEventListener("click", () => {
      const panel = this.#state.panel;
      const inboxPanel = panel === "inbox" || panel === "drafts" ? panel : null;
      if (inboxPanel && !this.#panel.hidden) this.#closePanel(false);
      else this.#openPanel(inboxPanel ?? "inbox", false);
    });
    this.#inboxTab.addEventListener("click", () => this.#openPanel("inbox", false));
    this.#draftsTab.addEventListener("click", () => this.#openPanel("drafts", false));
    this.#tabs.addEventListener("keydown", (event) => {
      // An arrow key a bar shortcut already took (a Dev shortcut such as Ctrl+ArrowRight) does not switch tabs.
      if ((event.key !== "ArrowLeft" && event.key !== "ArrowRight") || event.defaultPrevented) return;
      event.preventDefault();
      const next = this.#state.panel === "drafts" ? "inbox" : "drafts";
      this.#openPanel(next, false);
      (next === "drafts" ? this.#draftsTab : this.#inboxTab).focus();
    });
    this.#variantsButton.addEventListener("click", () => this.#togglePanel("variants"));
    this.#devButton.addEventListener("click", () => this.#togglePanel("dev"));
    this.#panelClose.addEventListener("click", () => this.#closePanel(true));
    this.#dock.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.#tooltipFor) this.#hideTooltip();
      // A key the bar's own shortcut already took (an Escape-based Dev shortcut) is not Escape here.
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || this.#shownPanel === null || this.#commentMode) return;
      event.preventDefault();
      // Escape first clears an inbox selection, then closes the panel.
      if (this.#state.panel === "inbox" && this.#threads.selectionSize > 0) {
        this.#threads.clearSelection();
        return;
      }
      this.#closePanel(true);
    });
    this.#applyState();
    this.#renderStatus({ kind: "unconfigured" });
    this.#renderDrafts();
    this.#renderCounts();
  }

  /** `http://127.0.0.1:<port>` of the daemon. */
  get daemonUrl(): string | null {
    return this.#daemonUrl;
  }

  set daemonUrl(value: string | null) {
    this.#daemonUrl = value ?? null;
    this.#queueReconnect();
  }

  /**
   * The project's root folder, as the dev server knows it. The toolbar keeps its place and state per project, and "Use
   * with your agent" fills the path into its setup commands. `null` keeps one state per origin.
   */
  get project(): string | null {
    return this.#project;
  }

  set project(value: string | null) {
    const root = typeof value === "string" && value ? value : null;
    if (root === this.#project) return;
    this.#project = root;
    this.#agentHelp.root = root;
    if (this.isConnected) {
      this.#state = readStoredState(this.#project);
      this.#threads.filter = this.#state.filter;
      this.#applyState();
      if (this.#ready) {
        this.#restoreDrafts();
        this.#restoreComposer();
      }
    }
  }

  /** The daemon's per-start token. It is never written to an attribute. */
  get token(): string | null {
    return this.#token;
  }

  set token(value: string | null) {
    this.#token = value ?? null;
    this.#queueReconnect();
  }

  /** The single letter that toggles comment mode (`c` by default). An empty string disables this shortcut. */
  get commentShortcut(): string {
    return this.#commentShortcut;
  }

  set commentShortcut(value: string) {
    const valid = typeof value === "string" && (value === "" || COMMENT_SHORTCUT_LETTER.test(value));
    this.#commentShortcut = valid ? value : DEFAULT_COMMENT_SHORTCUT;
    this.#updateCommentShortcut();
  }

  /**
   * Whether the bar records the page's console, error, network and WebSocket evidence and attaches it to comments; off
   * by default. Turned off, it starts no collectors (stopping them unless another bar uses them), and no comment is
   * posted with evidence from then on: drafts already in the tray lose theirs, and a send or Send all still collecting
   * stops and posts without.
   */
  get evidence(): boolean {
    return this.#evidence;
  }

  set evidence(value: boolean) {
    const on = Boolean(value);
    if (on === this.#evidence) return;
    this.#evidence = on;
    this.#composer.evidence.setEnabled(on);
    if (on) {
      if (this.isConnected) this.#releaseEvidence ??= pageEvidence().acquire();
      return;
    }
    this.#releaseEvidence?.();
    this.#releaseEvidence = null;
    this.#sendEvidence?.remove();
    this.#batchEvidence?.capture.remove();
    for (const draft of this.#drafts) {
      if (draft.evidence) this.#takeEvidenceOff(draft);
    }
    // The ones still waiting to be restored lose theirs too, also when it is on again by then.
    for (const move of this.#moves) move.evidence = false;
    this.#saveDrafts();
    if (!this.#sendingPick) this.#composerChanged();
    // In place: a draft being edited keeps its editor.
    this.#refreshDraftEvidence();
  }

  /**
   * Whether comment mode is on: the pointer is a crosshair, hovering outlines page elements and clicking one opens the
   * composer instead of reaching the page. Escape turns it off, as does sending a comment on its own. Changing it
   * dispatches {@link COMMENT_MODE_EVENT}.
   */
  get commentMode(): boolean {
    return this.#commentMode;
  }

  set commentMode(value: boolean) {
    const active = Boolean(value);
    if (active === this.#commentMode) return;
    this.#commentMode = active;
    this.#comment.setAttribute("aria-pressed", String(active));
    if (active && this.isConnected) this.#picker.start();
    if (!active) this.#leavePicking();
    this.#setCrosshair(active && this.isConnected);
    this.#applyAwake();
    this.dispatchEvent(new CustomEvent<CommentModeEventDetail>(COMMENT_MODE_EVENT, {
      bubbles: true, composed: true, detail: { active },
    }));
  }

  /** Whether the full toolbar shows; when `false` it is collapsed to its logo. Clicking the logo or Ctrl/Cmd+. toggles it. */
  get expanded(): boolean {
    return this.#state.expanded;
  }

  set expanded(value: boolean) {
    const expanded = Boolean(value);
    if (this.isConnected) {
      this.#setExpanded(expanded);
      return;
    }
    // The stored state is read on connection and would replace this, so remember it, even when it equals the default.
    this.#pendingExpanded = expanded;
    this.#state = { ...this.#state, expanded };
    this.#applyState();
  }

  /** The opposite of {@link expanded}, kept for pages written against the earlier, collapsible bar. */
  get collapsed(): boolean {
    return !this.expanded;
  }

  set collapsed(value: boolean) {
    this.expanded = !value;
  }

  /**
   * Asked by the dev server's plugin for each full reload of this page. `true` holds it: a comment is open, waits in the
   * tray or is being sent, or an earlier reload is still held, and the bar shows a chip with which the user reloads.
   * `false` lets the page reload.
   */
  holdReload(): boolean {
    return this.#reloadHold.hold();
  }

  /** How many comments wait in the draft tray. */
  get draftCount(): number {
    return this.#drafts.length;
  }

  attributeChangedCallback(name: string, _previous: string | null, value: string | null): void {
    if (name === "comment-shortcut") {
      this.commentShortcut = value ?? DEFAULT_COMMENT_SHORTCUT;
      return;
    }
    if (name === "project") {
      this.project = value;
      return;
    }
    if (name === "daemon-url") this.#daemonUrl = value;
    else if (name === "token") this.#token = value;
    this.#queueReconnect();
  }

  connectedCallback(): void {
    this.#state = readStoredState(this.#project);
    this.#threads.filter = this.#state.filter;
    this.#applyState();
    const pending = this.#pendingExpanded;
    this.#pendingExpanded = undefined;
    if (pending !== undefined) this.#saveState({ ...this.#state, expanded: pending });
    // Properties set on the element before it was upgraded are own properties that hide the accessors. They are
    // applied after the stored state, so an assigned `expanded` or `collapsed` wins over the saved one.
    for (const property of ["evidence", "project", "daemonUrl", "token", "commentShortcut", "commentMode", "expanded", "collapsed"] as const) {
      if (!Object.hasOwn(this, property)) continue;
      const value = (this as Record<string, unknown>)[property];
      delete (this as Record<string, unknown>)[property];
      (this as Record<string, unknown>)[property] = value;
    }
    // The page's evidence collectors run while a bar that uses them is in it; an `evidence`
    // assigned before the upgrade has been applied just above, so a bar mounted without evidence never patches the page.
    if (this.#evidence) this.#releaseEvidence ??= pageEvidence().acquire();
    // Not before this: restoring needs to know whether the bar records evidence, set just above or before the project.
    this.#ready = true;
    // Drafts kept, and a composer kept open for a comment being posted, while the bar was out of the document count
    // recent events again.
    this.#tray.refreshEvidence();
    this.#composer.evidence.resume();
    // The pins enter the top layer before the toolbar, so the toolbar and its sheet always paint over them.
    this.#pins.attach();
    this.#restoreDrafts();
    this.#raise();
    if (this.#commentMode) {
      this.#picker.start();
      this.#setCrosshair(true);
    }
    this.#watchZoom();
    window.addEventListener("keydown", this.#onKeydown, true);
    window.addEventListener("resize", this.#queueLayout);
    window.addEventListener("pagehide", this.#onPageHide);
    window.addEventListener("pageshow", this.#onPageShow);
    window.addEventListener("storage", this.#onStorage);
    // The panel's height cap leaves room for the toolbar as tall as it is (it wraps on a narrow screen), and the
    // toolbar and panel are placed again whenever either changes size.
    if (typeof ResizeObserver === "function" && !this.#heightObserver) {
      this.#heightObserver = new ResizeObserver(() => {
        this.#dock.style.setProperty("--ib-toolbar-height", `${this.#dock.getBoundingClientRect().height}px`);
        this.#layout();
      });
      this.#heightObserver.observe(this.#dock);
      this.#heightObserver.observe(this.#panel);
    }
    this.#layout();
    this.#watchUrl(true);
    this.#slots.attach();
    this.#dev.attach();
    this.#pins.update(this.#threads.threads, this.#threads.supportsDelivery);
    this.#restoreComposer();
    this.#reconnect();
  }

  disconnectedCallback(): void {
    this.#pendingPinReveal = null;
    if (this.#sizeRetry !== null) clearTimeout(this.#sizeRetry);
    this.#sizeRetry = null;
    // Leaving comment mode withdraws a screenshot still being taken (see #leavePicking).
    this.commentMode = false;
    this.#setCrosshair(false);
    this.#picker.mark(null);
    // A drag in progress ends here (its pointer capture went with the element), unsaved.
    if (this.#drag) {
      try {
        this.#logo.releasePointerCapture(this.#drag.pointerId);
      } catch {
        // Already released.
      }
    }
    this.#drag = null;
    this.#dock.removeAttribute("data-dragging");
    // A delete waiting for its undo is sent rather than lost with the bar.
    this.#threads.flushDeletes();
    window.removeEventListener("keydown", this.#onKeydown, true);
    window.removeEventListener("resize", this.#queueLayout);
    // Not told of other tabs' changes any more. This and a save still waiting also run if the page closes first; the
    // pagehide listener goes once nothing waits (see #runWaiting).
    this.#inTurn(this.#keepConflicts);
    window.removeEventListener("pageshow", this.#onPageShow);
    window.removeEventListener("storage", this.#onStorage);
    this.#heightObserver?.disconnect();
    this.#heightObserver = null;
    if (this.#layoutFrame !== null) cancelAnimationFrame(this.#layoutFrame);
    this.#layoutFrame = null;
    this.#hideTooltip();
    this.#watchUrl(false);
    this.#pins.detach();
    this.#zoomObserver?.disconnect();
    this.#zoomObserver = null;
    this.#slots.detach();
    this.#dev.detach();
    this.#connection?.stop();
    this.#connection = null;
    this.#updateNotice.update(null);
    this.#agent.stop();
    this.#agentRuns.disconnected();
    this.#releaseEvidence?.();
    this.#releaseEvidence = null;
    // The composer stays while its comment is being posted (see #leavePicking), but its count stops with the bar.
    this.#composer.evidence.pause();
    if (this.#reportTimer) clearTimeout(this.#reportTimer);
    this.#reportTimer = null;
    this.#followComposer(false);
  }

  /**
   * Leaving the page sends a delete still waiting for its undo, so a reload does not bring the threads back, and stores the
   * tray without waiting for its turn, which may not come any more.
   */
  readonly #onPageHide = (): void => {
    this.#threads.flushDeletes();
    for (const work of this.#waitingWork) this.#runWaiting(work);
    this.#keepConflicts();
  };

  /** Back or Forward brought this page out of the browser's memory: a later page of the tab may have changed the comment. */
  readonly #onPageShow = (event: PageTransitionEvent): void => {
    // A comment that could not be stored stays; the other one opens once it is done.
    if (!event.persisted || !this.#composerSaved || this.#sendingPick || !this.#composerStore?.changedLater) return;
    this.#cancelPick();
    this.#restoreComposer(true);
  };

  #layoutFrame: number | null = null;

  readonly #queueLayout = (): void => {
    if (this.#layoutFrame !== null) return;
    this.#layoutFrame = requestAnimationFrame(() => {
      this.#layoutFrame = null;
      this.#layout();
    });
  };

  readonly #onKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && !event.isComposing && this.#tooltipFor?.dataset.role === "pin") this.#hideTooltip();
    // Before the repeat check: a held Dev shortcut keeps its key from the bar's other handlers.
    if (this.#onDevShortcut(event)) return;
    if (event.repeat) return;
    // Text fields keep both shortcuts: Ctrl/Cmd+. is an editor command in some (Quick Fix), and the comment key is a letter.
    if (isTextEntry(event.composedPath()[0])) return;
    // Turned off in the settings: the page keeps both keys.
    if (!this.#state.shortcuts) return;
    if (isToggleShortcut(event)) {
      event.preventDefault();
      const focusInside = this.#root.activeElement !== null;
      this.#setExpanded(!this.#state.expanded);
      // Expanding moves focus into the toolbar so keyboard users can carry on; collapsing moves focus that was inside to
      // the logo, the one control left (unless a panel or comment mode keeps the toolbar showing).
      if (this.#state.expanded) this.#comment.focus();
      else if (focusInside && (!this.#root.activeElement || !isRendered(this.#root.activeElement))) this.#logo.focus();
      return;
    }
    if (typeof event.key !== "string" || !this.#commentShortcutPattern?.test(event.key)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    event.preventDefault();
    this.commentMode = !this.#commentMode;
  };

  /**
   * The Dev sheet's shortcut opens the sheet, or closes it when it is open. It works while the page has controls and
   * the settings leave the bar's shortcuts on; a combination with Ctrl or Cmd also works in a text field, since it is
   * never typing. Returns whether it took the key.
   */
  #onDevShortcut(event: KeyboardEvent): boolean {
    // A config set by hand after the bar mounted announces nothing: its shortcut is read again here.
    this.#dev.refreshShortcut();
    const shortcut = this.#devShortcut;
    const open = this.#shownPanel === "dev" && !this.#panel.hidden;
    if (!shortcut || (this.#dev.count === 0 && !open) || !this.#state.shortcuts || event.isComposing || !shortcut.matches(event)) return false;
    // AltGr reports Ctrl and Alt on Windows: in a text field it is typing a character, not a shortcut.
    const altGraph = typeof event.getModifierState === "function" && event.getModifierState("AltGraph");
    if ((!shortcut.command || altGraph) && isTextEntry(event.composedPath()[0])) return false;
    // The key belongs to the Dev sheet alone: a combination the bar also uses (Ctrl+Enter in the composer, an arrow
    // in a list) must not act there too. This listener runs first, on the window in the capture phase.
    event.preventDefault();
    event.stopImmediatePropagation();
    // Holding the keys down repeats them: only the first press opens or closes the sheet.
    if (event.repeat) return true;
    if (open) {
      // Focus goes back to the Dev button only when it was in the bar; a page that had it keeps it.
      this.#closePanel(this.#root.activeElement !== null);
    } else {
      this.#openPanel("dev", true);
    }
    return true;
  }

  /** The page's controls or its shortcut changed: the Dev button shows while there are controls. */
  #onDevControls(count: number): void {
    // The daemon learns of the page once it has controls.
    this.#agentRuns.announce();
    this.#devShortcut = parseDevShortcut(this.#dev.shortcut, isApplePlatform());
    if (this.#devShortcut) this.#devButton.setAttribute("aria-keyshortcuts", this.#devShortcut.aria);
    else this.#devButton.removeAttribute("aria-keyshortcuts");
    tip(this.#devButton, "Dev controls", this.#devShortcut?.label ?? null, "Run this page's dev controls and presets");
    const hidden = count === 0;
    const firstSeen = !hidden && !this.#devSeen;
    if (firstSeen) this.#devSeen = true;
    if (this.#devButton.hidden === hidden && !firstSeen) return;
    const hadFocus = this.#root.activeElement === this.#devButton;
    this.#devButton.hidden = hidden;
    if (hidden && hadFocus) this.#logo.focus();
    if (hidden && this.#tooltipFor === this.#devButton) this.#hideTooltip();
    // A stored Dev sheet shows once the page has its first controls.
    if (firstSeen && this.#state.panel === "dev") this.#applyState();
    else this.#layout();
  }

  #updateCommentShortcut(): void {
    this.#commentShortcutPattern = this.#commentShortcut ? new RegExp(`^${this.#commentShortcut}$`, "iu") : null;
    const upper = this.#commentShortcut.toUpperCase();
    const shortcut = this.#commentShortcutPattern?.test(upper) ? upper : this.#commentShortcut;
    if (shortcut) this.#comment.setAttribute("aria-keyshortcuts", shortcut);
    else this.#comment.removeAttribute("aria-keyshortcuts");
    tip(this.#comment, "Comment", shortcut, "Pick an element and write a comment on it. Esc leaves.");
    this.#settings.commentShortcut = shortcut;
    if (this.#tooltipFor === this.#comment) this.#showTooltip(this.#comment);
  }

  /** Takes a click in comment mode; refused while the current pick's comment is being sent. */
  #onPick(element: Element): boolean {
    if (this.#sendingPick !== null && this.#sendingPick === this.#pick) return false;
    this.#pick?.withdraw.abort();
    const withdraw = new AbortController();
    const target = describeTarget(element);
    this.#pick = {
      element,
      target,
      label: labelElement(element, target),
      pageUrl: /^https?:$/.test(location.protocol) ? reportPageUrl(location.href) : null,
      activeVariants: readActiveVariants(),
      devState: captureDevState(safeControlsApi(), { ranByAgent: (seq) => this.#agentRuns.ranByAgent(seq) }),
      screenshot: this.#state.screenshots
        ? captureScreenshot(element, this, this.#renderSlot, { maxBytes: MAX_ATTACHMENT_BYTES }, withdraw.signal)
        : Promise.resolve({ ok: false, reason: "Screenshots are turned off in Iterbar's settings." }),
      withdraw,
      attemptId: localId("attempt"),
      tried: false,
      restored: false,
    };
    this.#openComposer(this.#pick);
    this.#saveComposer();
    return true;
  }

  #openComposer(pick: Pick): void {
    this.#composer.show(pick.label);
    this.#placeComposer();
    this.#followComposer(true);
    this.#applyAwake();
  }

  /** Stores the composer's comment as it is now, or that there is none; whether that worked. */
  #saveComposer(store = this.#composerStore): boolean {
    const pick = this.#pick;
    const { text } = this.#composer;
    const saved = store?.save(pick && pick.pageUrl !== null && text.trim().length > 0 ? {
      text, attemptId: pick.attemptId, evidence: this.#composer.evidence.attached, target: pick.target, pageUrl: pick.pageUrl,
      activeVariants: pick.activeVariants, ...(pick.tried ? { sending: true } : {}),
    } : null) ?? false;
    // A page the daemon cannot file comments for has none stored.
    if (store === this.#composerStore) this.#composerSaved = saved && pick?.pageUrl !== null;
    return saved;
  }

  /** The user changed the comment: it is another one than was sent before, here or in a duplicated tab, not a retry. */
  #composerChanged(): void {
    const pick = this.#pick;
    if (pick) {
      pick.attemptId = localId("attempt");
      pick.tried = false;
      this.#composer.retry = false;
    }
    this.#saveComposer();
  }

  /**
   * Opens the composer as it was when the page reloaded, in comment mode and on the same element, once for each project
   * the bar is given. A comment that was being sent says it is unsent, and offers a retry. One that is open when the
   * project changes moves to the new project, or stays with the earlier one until it is done (see {@link #closeComposer})
   * when the new project has a comment of its own or there is no room.
   */
  #restoreComposer(again = false): void {
    const previous = this.#composerStore;
    if (!again && previous && previous.project === this.#project) return;
    const store = new ComposerStore(this.#project);
    const stored = store.load();
    if (this.#pick) {
      if (stored || !this.#saveComposer(store)) return;
      previous?.save(null);
    }
    this.#composerStore = store;
    this.#composerSaved = this.#pick?.pageUrl !== null;
    if (!stored) return;
    const evidence = stored.evidence && this.#evidence;
    const pick: Pick = {
      ...restoredPick(stored),
      // Without its evidence it is a new attempt, as for a draft.
      attemptId: stored.evidence && !evidence ? localId("attempt") : stored.attemptId,
      tried: stored.sending === true,
      restored: true,
    };
    this.commentMode = true;
    this.#pick = pick;
    this.#openComposer(pick);
    // The box is ticked for each new comment, also while evidence is off and the box hidden.
    this.#composer.restore(stored.text, evidence || !this.#evidence);
    if (pick.tried) {
      this.#composer.retry = true;
      this.#composer.showError("Unsent: the page reloaded before the daemon confirmed this comment. Press Retry to send it again.");
    }
    this.#composer.elementMissing = true;
    this.#findRestoredPick();
    this.#saveComposer();
  }

  /** Points the composer at a restored pick's element, once the page has it and again when the page replaces it. */
  #findRestoredPick(): void {
    const pick = this.#pick;
    if (!pick?.restored) return;
    const element = this.#pins.findRecorded({ target: pick.target, pageUrl: pick.pageUrl!, activeVariants: [...pick.activeVariants] });
    if (element === pick.element) return;
    pick.element = element;
    this.#composer.elementMissing = element === null;
    this.#picker.showPicked(element);
    this.#queuePlaceComposer();
  }

  /**
   * Drops the pick and closes the composer; comment mode stays on. A send still waiting for its screenshot is
   * withdrawn (see {@link #send}); one already posted cannot be, and Cancel is disabled meanwhile.
   */
  #cancelPick(): void {
    if (this.#postingPick !== null && this.#postingPick === this.#pick) return;
    this.#pick?.withdraw.abort();
    this.#pick = null;
    this.#closeComposer();
    this.#picker.clearPick();
  }

  /**
   * Stops picking. The pick and the composer go too, withdrawing a send still waiting for its screenshot, unless
   * the comment is already posted: then the composer stays until the daemon answers, so it never looks discarded.
   */
  #leavePicking(): void {
    this.#picker.stop();
    if (this.#postingPick !== null && this.#postingPick === this.#pick) return;
    this.#pick?.withdraw.abort();
    this.#pick = null;
    this.#closeComposer();
  }

  /** The comment on `pick` was stored: comment mode ends, and the pick and composer go. */
  #finishPick(pick: Pick): void {
    if (this.#pick !== pick) return;
    if (this.#commentMode) {
      this.commentMode = false;
      return;
    }
    this.#pick = null;
    this.#closeComposer();
  }

  /** Closes the composer; focus inside it moves to the comment button rather than being lost with it. */
  #closeComposer(): void {
    const focused = this.#root.activeElement;
    this.#composer.close();
    // Another comment may be stored: the new project's own, or a later page's that this one did not replace.
    if (!this.#saveComposer() || this.#composerStore?.project !== this.#project) {
      queueMicrotask(() => {
        if (this.isConnected && !this.#pick) this.#restoreComposer(true);
      });
    }
    this.#followComposer(false);
    this.#setVisiblePanel(this.#shownPanel);
    if (focused && this.#composer.element.contains(focused)) this.#comment.focus();
    this.#applyAwake();
    this.#revealPendingPin();
  }

  /**
   * Puts the composer next to the picked element: below it, or above when there is no room below. The composer cancels
   * any page zoom it inherits (see {@link #fitZoom}), so its CSS pixels are viewport pixels, as the rectangles are.
   */
  #placeComposer(): void {
    const pick = this.#pick;
    if (!pick || !this.#composer.open) return;
    const rect = pick.element?.isConnected ? pick.element.getBoundingClientRect() : null;
    // The visual viewport is what the user sees: it leaves out scrollbars, is not scaled by a page zoom, and when
    // pinch-zoomed is a panned part of the layout viewport that rectangles and fixed positions are measured in. So
    // placement happens in its coordinates and is translated back.
    const visual = window.visualViewport;
    const offset = { left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0 };
    const viewport = { width: visual?.width ?? window.innerWidth, height: visual?.height ?? window.innerHeight };
    const composer = this.#composer.element;
    const scrollTop = composer.scrollTop;
    // Measure the full composer within the viewport before choosing how much space to give it.
    composer.style.maxWidth = `${Math.max(0, viewport.width - 2 * BAR_MARGIN_PX)}px`;
    composer.style.maxHeight = `${Math.max(0, viewport.height - 2 * BAR_MARGIN_PX)}px`;
    let box = composer.getBoundingClientRect();
    const gap = 8;
    let minLeft = BAR_MARGIN_PX;
    let barTop = this.#logo.parentElement!.getBoundingClientRect().top;
    const selected = this.#shownPanel;
    if (selected) {
      // Measure a temporarily hidden panel again. It can reappear if the viewport grows or the composer shrinks.
      const wasHidden = this.#panel.hidden;
      if (wasHidden) {
        this.#panel.hidden = false;
        this.#layout();
        barTop = this.#logo.parentElement!.getBoundingClientRect().top;
      }
      const panel = this.#panel.getBoundingClientRect();
      const leftEdge = panel.left - offset.left - gap;
      const rightEdge = panel.right - offset.left + gap;
      const boundary = Math.min(barTop, panel.top);
      const room = boundary - offset.top - gap - BAR_MARGIN_PX;
      const minimumHeight = 100;
      if (leftEdge >= box.width + BAR_MARGIN_PX) {
        viewport.width = Math.min(viewport.width, leftEdge + BAR_MARGIN_PX);
      } else if (viewport.width - rightEdge >= box.width + BAR_MARGIN_PX) {
        minLeft = Math.max(minLeft, rightEdge);
      } else if (room >= Math.min(minimumHeight, box.height)) {
        barTop = boundary;
        if (room < box.height) {
          composer.style.maxHeight = `${room}px`;
          box = composer.getBoundingClientRect();
        }
      } else {
        const focused = this.#root.activeElement;
        this.#setVisiblePanel(null);
        this.#layout();
        barTop = this.#logo.parentElement!.getBoundingClientRect().top;
        if (focused && this.#panel.contains(focused)) this.#panelButton(selected).focus();
      }
      if (wasHidden && !this.#panel.hidden) this.#setVisiblePanel(selected);
    }
    const reserved = Math.max(0, offset.top + viewport.height - barTop);
    const target = rect
      ? { left: rect.left - offset.left, top: rect.top - offset.top, width: rect.width, height: rect.height }
      : { left: viewport.width / 2 - box.width / 2, top: viewport.height / 3, width: 0, height: 0 };
    const { left, top } = anchorPopover(target, { width: box.width, height: box.height }, viewport, reserved + gap);
    this.#composer.moveTo(Math.max(minLeft, left) + offset.left, top + offset.top);
    composer.scrollTop = scrollTop;
    this.#revealPendingPin();
  }

  readonly #queuePlaceComposer = (): void => {
    if (this.#composerFrame !== null) return;
    this.#composerFrame = requestAnimationFrame(() => {
      this.#composerFrame = null;
      this.#placeComposer();
    });
  };

  /** Keeps the composer next to its element while the page scrolls or resizes. */
  #followComposer(on: boolean): void {
    window.removeEventListener("scroll", this.#queuePlaceComposer, true);
    window.removeEventListener("resize", this.#queuePlaceComposer);
    window.visualViewport?.removeEventListener("scroll", this.#queuePlaceComposer);
    window.visualViewport?.removeEventListener("resize", this.#queuePlaceComposer);
    this.#composerObserver?.disconnect();
    this.#composerObserver = null;
    if (this.#composerFrame !== null) cancelAnimationFrame(this.#composerFrame);
    this.#composerFrame = null;
    if (!on) return;
    window.addEventListener("scroll", this.#queuePlaceComposer, { capture: true, passive: true });
    window.addEventListener("resize", this.#queuePlaceComposer, { passive: true });
    // Pinch-zooming and panning move the visual viewport without scrolling the page.
    window.visualViewport?.addEventListener("scroll", this.#queuePlaceComposer, { passive: true });
    window.visualViewport?.addEventListener("resize", this.#queuePlaceComposer, { passive: true });
    // An error or a resized text area changes its height, which can change where it fits.
    if (typeof ResizeObserver === "function") {
      this.#composerObserver = new ResizeObserver(this.#queuePlaceComposer);
      this.#composerObserver.observe(this.#composer.element);
      // A panel opening, closing or changing size above the toolbar changes the room the composer must keep clear.
      this.#composerObserver.observe(this.#panel);
    }
  }

  /**
   * Sends a comment on the current pick on its own, with its screenshot or the reason there is none. On success the
   * thread is shown and comment mode ends; on failure the composer keeps the text and shows why. Cancel or Escape while
   * the screenshot is being taken stops it and withdraws the comment before anything is posted.
   */
  async #send(text: string): Promise<void> {
    const pick = this.#pick;
    if (!pick || this.#sendingPick === pick) return;
    const connection = this.#connection;
    const problem = this.#sendProblem(pick);
    if (!connection || problem) {
      this.#composer.showError(problem ?? "");
      return;
    }
    this.#sendingPick = pick;
    // Stored as being sent, so a reload from here on brings it back as unsent.
    pick.tried = true;
    this.#saveComposer();
    this.#composer.setBusy(true);
    // The evidence window is anchored now, when the comment is sent, and closes a few seconds later.
    const evidence = this.#composer.evidence.attached ? new EvidenceCapture(pageEvidence(), { signal: pick.withdraw.signal }) : null;
    this.#sendEvidence = evidence;
    if (evidence) this.#composer.evidence.setCollecting(true);
    try {
      const [screenshot] = await Promise.all([pick.screenshot, evidence?.ready()]);
      // Cancelled, Escaped or replaced while the screenshot or evidence was being taken: the comment was withdrawn.
      if (this.#pick !== pick) return;
      if (this.#sendEvidence === evidence) this.#sendEvidence = null;
      // Read now, right before the post: evidence removed (turned off) at any moment until here goes without, even when
      // it was ready earlier and evidence has been turned back on since.
      const snapshot = this.#evidence ? evidence?.snapshot ?? null : null;
      this.#composer.evidence.setCollecting(false);
      this.#postingPick = pick;
      this.#composer.setBusy(true, false);
      const feedback = await connection.sendFeedback(this.#feedbackDraft(pick, text, screenshot, snapshot, null, pick.attemptId),
        screenshot.ok ? screenshot.png : null, snapshot?.file ?? null);
      this.#postingPick = null;
      if (this.#connection === connection) this.#threads.merge(feedback);
      this.#announce("Comment sent.");
      this.#finishPick(pick);
    } catch (error) {
      if (this.#pick === pick) {
        this.#composer.showError((error as Error).message);
        this.#composer.retry = true;
      }
    } finally {
      if (evidence && this.#sendEvidence === evidence) this.#sendEvidence = null;
      if (this.#postingPick === pick) this.#postingPick = null;
      if (this.#sendingPick === pick) this.#sendingPick = null;
      if (this.#pick === pick) this.#composer.setBusy(false);
    }
  }

  /** Sends the user's choice of a slot's winning variant, on the page `pageUrl`, as `choose_variant` feedback. */
  async #sendChoice(choice: ActiveVariant, note: string, pageUrl: string | null): Promise<void> {
    const connection = this.#connection;
    if (!connection) throw new Error("Choosing a winner needs the Iterbar daemon, and the bar has none. Start the dev server with the Iterbar plugin.");
    if (pageUrl === null) throw new Error("This page's URL is not http or https, so the daemon cannot file a choice for it.");
    const feedback = await connection.sendFeedback(chooseVariantDraft(choice, note, pageUrl, readActiveVariants()), null, null);
    // The chooser's status line says it was sent.
    if (this.#connection === connection) this.#threads.merge(feedback);
  }

  /** Why a comment on `pick` cannot be sent, or `null` when it can. */
  #sendProblem(pick: DraftPick): string | null {
    if (!this.#connection) {
      return "Comments need the Iterbar daemon, and the bar has none. Start the dev server with the Iterbar plugin.";
    }
    if (pick.pageUrl === null) return "This page's URL is not http or https, so the daemon cannot file a comment for it.";
    return null;
  }

  /**
   * Records the pending batch sizes. One the daemon could not take stays pending and is tried again after a pause
   * (doubling up to a minute) and at the next Send all; a store that no longer holds the batch, or holds more comments
   * than the size (one arrived since), ends it. The inbox then lists the batch again.
   */
  async #recordSizes(connection: DaemonConnection): Promise<void> {
    // One run at a time: Send all, a reconnect and the timer all wait for the run in flight, which goes on through
    // whichever connection is current when it schedules its retry.
    while (this.#sizeRun) await this.#sizeRun;
    const run = this.#recordSizesOnce(connection);
    this.#sizeRun = run;
    try {
      await run;
    } finally {
      this.#sizeRun = null;
    }
  }

  async #recordSizesOnce(connection: DaemonConnection): Promise<void> {
    if (this.#sizeRetry !== null) clearTimeout(this.#sizeRetry);
    this.#sizeRetry = null;
    let recorded = false;
    for (const [batchId, size] of [...this.#pendingSizes]) {
      // Switched daemons meanwhile: the rest go through the current connection, at the retry scheduled below.
      if (this.#connection !== connection) break;
      const done = await connection.setBatchSize(batchId, size).then(() => true, (error: unknown) =>
        error instanceof DaemonRequestError && (error.code === "not_found" || error.code === "batch_changed"));
      if (done && this.#connection === connection && this.#pendingSizes.get(batchId) === size) {
        this.#pendingSizes.delete(batchId);
        recorded = true;
      }
    }
    if (recorded && this.#connection === connection) connection.refresh();
    if (this.#pendingSizes.size === 0 || !this.isConnected) {
      this.#sizeDelay = SIZE_RETRY_MS;
      return;
    }
    // Cut short by a daemon switch: retried through the new connection after the first pause (sooner once it opens its
    // events), without counting as a failure.
    const switched = this.#connection !== connection;
    const delay = switched ? SIZE_RETRY_MS : this.#sizeDelay;
    this.#sizeDelay = switched ? SIZE_RETRY_MS : Math.min(delay * 2, MAX_SIZE_RETRY_MS);
    this.#scheduleSizes(delay);
  }

  #scheduleSizes(delay: number): void {
    this.#sizeRetry = setTimeout(() => {
      this.#sizeRetry = null;
      const current = this.#connection;
      if (current && this.isConnected) void this.#recordSizes(current);
    }, delay);
  }

  #feedbackDraft(
    pick: DraftPick, text: string, screenshot: ScreenshotResult, evidence: EvidenceSnapshot | null,
    batch: { readonly id: string; readonly size: number; readonly index: number; readonly continues: string | null } | null,
    attemptId: string | null = null,
  ): FeedbackDraft {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "comment",
      text,
      pageUrl: pick.pageUrl!,
      target: pick.target,
      activeVariants: [...pick.activeVariants],
      screenshotUnavailableReason: screenshot.ok ? null : screenshot.reason,
      evidenceWindow: evidence ? evidence.window : null,
      ...(batch ? { batchId: batch.id, batchSize: batch.size, batchIndex: batch.index } : {}),
      ...(batch?.continues ? { batchContinues: batch.continues } : {}),
      ...(attemptId === null ? {} : { attemptId }),
      ...(pick.devState ? { devState: pick.devState } : {}),
    };
  }

  /** Moves the current pick and `text` into the draft tray; comment mode stays on for the next pick. */
  #addDraft(text: string): void {
    const pick = this.#pick;
    if (!pick || this.#sendingPick === pick) return;
    if (pick.pageUrl === null) {
      this.#composer.showError("This page's URL is not http or https, so the daemon cannot file a comment for it.");
      return;
    }
    if (this.#drafts.length >= MAX_DRAFTS) {
      this.#composer.showError(`The tray holds ${MAX_DRAFTS} drafts. Send them, or remove some, before adding more.`);
      return;
    }
    // Whether the draft keeps its evidence; the window itself opens when Send all sends it.
    const evidence = this.#composer.evidence.attached;
    this.#drafts.push({
      id: localId("draft"), attemptId: localId("attempt"), pick, text, state: "draft", error: null, batchId: null, batchIndex: null,
      mayBeStored: false, mayBeStoredInEarlierBatch: false, evidence,
    });
    this.#saveDrafts();
    // The pick now belongs to the draft: its screenshot carries on.
    this.#pick = null;
    this.#closeComposer();
    this.#picker.clearPick();
    this.#batchError = null;
    this.#renderDrafts();
    const count = this.#drafts.length;
    this.#announce(`Draft added. ${count} ${count === 1 ? "draft" : "drafts"} waiting; Send all is in the draft tray.`);
  }

  /** Runs `work` in this tab's turn at the stored trays. Asked for again while it waits, it still runs once. */
  #inTurn(work: () => void): void {
    if (this.#hasTurn) {
      work();
      return;
    }
    if (this.#waitingWork.has(work)) return;
    this.#waitingWork.add(work);
    inDraftsTurn(() => this.#runWaiting(work));
    // A removed bar took the listener off once nothing waited; late work needs it again until its turn comes.
    if (!this.isConnected && this.#waitingWork.size > 0) window.addEventListener("pagehide", this.#onPageHide);
  }

  /** Runs `work`, unless it no longer waits: the page was left, or an earlier turn included it. */
  #runWaiting(work: () => void): void {
    if (!this.#waitingWork.delete(work)) return;
    this.#hasTurn = true;
    try {
      work();
    } finally {
      this.#hasTurn = false;
      if (!this.isConnected && this.#waitingWork.size === 0 && this.#sentRetry === null) window.removeEventListener("pagehide", this.#onPageHide);
    }
  }

  /** Stores the tray, as it is when this tab's turn comes. */
  #saveDrafts(): void {
    this.#inTurn(this.#storeTray);
  }

  readonly #storeTray = (): void => {
    this.#writeTray();
    if (!this.isConnected) this.#keepConflicts();
  };

  #writeTray(): void {
    // Before a draft that is gone leaves the tray, which has to say so when its evidence is stuck.
    this.#removeStoredEvidence();
    const gone = this.#dropLost();
    const drafts = this.#storedDrafts();
    const stores = [...this.#stores, ...this.#owing];
    const elsewhere = heldElsewhere(stores.map(({ project }) => project));
    const changes = { withdrawn: this.#evidenceRemoved, cancelled: this.#cancelled, gone, left: this.#left, elsewhere };
    const saved = this.#draftStore?.save(drafts, changes) ?? false;
    // Until the tray has moved, an earlier project's copy follows it, so a sent or removed draft leaves that one too.
    const refused = new Set(this.#movingFrom.filter((store) => !store.save(saved ? [] : drafts, changes)));
    // The tray is not in these any more: what they still hold of it, and what left it, is to go.
    for (const store of this.#owing) if (!store.save([], { ...changes, retryMoveCleanup: true })) refused.add(store);
    const removed = [...this.#left.values()].filter(({ id, sent }) => !sent && !this.#cancelled.has(id));
    const copies = markCopies([...this.#sent, ...removed], stores.map(({ project }) => project));
    this.#removeStoredEvidence();
    const unmarked = new Set([...copies, ...stores.flatMap((store) => store.unmarked(this.#left, this.#cancelled))]);
    this.#owing = [...this.#owing, ...(saved ? this.#movingFrom : [])].filter((store) => refused.has(store) || store.unmarked(this.#left, this.#cancelled).length > 0);
    if (saved) {
      this.#movingFrom = [];
      this.#keptFrom.clear();
    }
    this.#traySaved = saved && refused.size === 0 && this.#evidenceStuck.size === 0 && unmarked.size === 0;
    this.#followSent(new Set(this.#sent.filter(({ id }) => this.#evidenceStuck.has(id) || unmarked.has(id))));
  }

  /** Goes on telling the other tabs of the sent drafts in `waiting`, and of no others, until storage takes them. */
  #followSent(waiting: ReadonlySet<DepartedDraft>): void {
    for (const [departure, release] of this.#sentHolds) {
      if (waiting.has(departure)) continue;
      release();
      this.#sentHolds.delete(departure);
    }
    if (this.#sentRetry !== null) clearTimeout(this.#sentRetry);
    // The user is done with it, so no later change of theirs may come to store it.
    this.#sentRetry = waiting.size > 0
      ? setTimeout(() => {
        this.#sentRetry = null;
        this.#saveDrafts();
      }, SENT_RETRY_MS)
      : null;
  }

  /** The stores of the tray's project and of those it is leaving. */
  get #stores(): DraftStore[] {
    return [...(this.#draftStore ? [this.#draftStore] : []), ...this.#movingFrom];
  }

  /**
   * Takes evidence removed here off the stored drafts, in every project: another tab may have moved one to a project that is
   * not this tab's. A draft here says so when a list refuses it.
   */
  #removeStoredEvidence(): void {
    const before = this.#evidenceStuck;
    this.#evidenceStuck = removeStoredEvidence(this.#evidenceRemoved, [...this.#stores, ...this.#owing]);
    if (!this.#drafts.some(({ id }) => before.has(id) !== this.#evidenceStuck.has(id))) return;
    // First in place, which moves focus on a button that goes to the same draft's Remove.
    this.#refreshDraftEvidence();
    this.#renderDrafts(true);
  }

  /**
   * Takes what other tabs took: the drafts they sent or removed, and evidence they removed, or may have removed before they
   * sent or removed the draft, at once, as their version may be gone when this tab's is stored. While a batch is sent its
   * drafts stay in the tray for Send all to withdraw. The ids of the drafts that are gone and still in the tray.
   */
  #dropLost(): ReadonlySet<string> {
    const stores = this.#stores;
    const { gone, bare } = DraftStore.lost(this.#storedDrafts(), stores, this.#keptFrom);
    for (const theirs of bare) {
      const draft = this.#drafts.find(({ id }) => id === theirs.id)!;
      draft.evidence = false;
      draft.attemptId = theirs.text === draft.text ? theirs.attemptId : attemptWithoutEvidence(draft.attemptId);
      this.#evidenceRemoved.add(draft.id);
      // The next sync sees no difference any more, and cancelling an edit must not remove what another tab changed. A text
      // kept here that no other tab has seen still goes with its edit; one may be stored while the tray is not, whole.
      if (!this.#keptFrom.has(draft.id) || stores.some((store) => store.knows(draft.id))) this.#tray.releaseEdit(draft.id);
    }
    if (bare.length > 0) this.#refreshDraftEvidence();
    // A save that waits withdraws them in its turn, when it is known whether evidence removed here is still stored in another
    // project: such a draft stays, so its removal can be tried again.
    const leaving = this.#sendingBatch || this.#waitingWork.has(this.#storeTray) ? [] : this.#drafts.filter(({ id }) => gone.has(id) && !this.#evidenceStuck.has(id));
    for (const draft of leaving) {
      // The text being typed stays, without the evidence.
      draft.evidence = false;
      const edit = this.#tray.unsavedEdit;
      if (edit?.id === draft.id) this.#tray.moveEdit(this.#keepText(draft, edit.text));
      this.#withdrawGone(draft);
    }
    if (leaving.length > 0) this.#renderDrafts(true);
    return gone;
  }

  /**
   * Settles, in the tray and in storage, the drafts whose text another tab changed too, when no `storage` event may come
   * to do it: the page closes, or the bar was removed. Unlike {@link #syncDrafts} it may run while a batch is sent, so
   * this tab's draft stays the one it is, under a new id, and the other tab's text joins the tray before it. An edit the
   * other tab's text kept out of storage is also stored when that text is gone by now, or changed back.
   */
  readonly #keepConflicts = (): void => {
    // Before a draft gets a new id, by which no store knows it.
    this.#dropLost();
    let settled = false;
    for (const store of [this.#draftStore, ...this.#movingFrom]) {
      for (const theirs of store?.takeConflicts(this.#storedDrafts()) ?? []) {
        const edit = this.#tray.unsavedEdit;
        const index = this.#drafts.findIndex(({ id }) => id === theirs.id);
        const draft = this.#drafts[index]!;
        draft.id = localId("draft");
        // Those are of the draft that is the other tab's now.
        delete draft.superseded;
        this.#keptFrom.set(draft.id, theirs.id);
        // Evidence one of the tabs removed is off for both texts.
        if (draft.evidence && !theirs.evidence) {
          draft.evidence = false;
          draft.attemptId = attemptWithoutEvidence(draft.attemptId);
        }
        this.#drafts.splice(index, 0, {
          id: theirs.id, attemptId: theirs.attemptId, pick: { ...draft.pick, withdraw: new AbortController() }, text: theirs.text,
          state: "draft", error: null, batchId: null, batchIndex: null, mayBeStored: false, mayBeStoredInEarlierBatch: false,
          evidence: theirs.evidence, superseded: theirs.superseded,
        });
        if (edit?.id === theirs.id) this.#tray.moveEdit(this.#keepText(draft, edit.text, theirs.id));
        this.#tray.releaseEdit(theirs.id);
        settled = true;
      }
    }
    if (settled || !this.#traySaved) this.#writeTray();
    if (settled) this.#renderDrafts(true);
  };

  readonly #onStorage = (event: StorageEvent): void => {
    if (this.#draftStore && concernsDrafts(event)) this.#syncDrafts();
  };

  /** Takes over what another tab did to the drafts in the tray: one sent or removed there goes, an edited one changes. */
  #syncDrafts(): void {
    // Only removed evidence goes while a batch is sent; Send all syncs again before the next one.
    this.#dropLost();
    if (!this.#draftStore || this.#sendingBatch || this.#drafts.length === 0) return;
    const before = this.#storedDrafts();
    // One missing only from the tray's own project is still in one it is leaving.
    const current = new Map([...before, ...this.#draftStore.sync(before)].map((draft) => [draft.id, draft]));
    const conflicts = new Set<string>();
    for (const theirs of this.#draftStore.takeConflicts(before)) {
      current.set(theirs.id, theirs);
      conflicts.add(theirs.id);
    }
    if (before.every((draft) => current.get(draft.id) === draft || JSON.stringify(current.get(draft.id)) === JSON.stringify(draft))) {
      // There may be room now for a draft that had none; otherwise this writes nothing.
      this.#saveDrafts();
      return;
    }
    const edit = this.#tray.unsavedEdit;
    for (const draft of [...this.#drafts]) {
      const now = current.get(draft.id);
      // Not a text kept just now.
      if (!now) continue;
      if (now.text !== draft.text) {
        // Evidence another tab removed is off for the texts kept here too.
        if (!now.evidence) draft.evidence = false;
        // Each goes right after `draft`, so the text being typed comes last.
        if (edit?.id === draft.id) this.#tray.moveEdit(this.#keepText(draft, edit.text));
        if (conflicts.has(draft.id)) this.#keepText(draft, draft.text);
      }
      if (now.text !== draft.text || now.attemptId !== draft.attemptId) this.#tray.releaseEdit(draft.id);
      this.#takeOver(draft, now);
    }
    // Writes only what is new: a kept text, or evidence that stays removed.
    this.#saveDrafts();
    this.#renderDrafts(true);
  }

  /** `draft` as another tab stored it. */
  #takeOver(draft: Draft, now: StoredDraft): void {
    // This tab's attempt with another text, or without its evidence, is a new one.
    const other = now.text !== draft.text || now.evidence !== draft.evidence;
    draft.attemptId = other && now.attemptId === draft.attemptId ? localId("attempt") : now.attemptId;
    draft.text = now.text;
    draft.superseded = now.superseded;
    draft.evidence = now.evidence && this.#evidence;
  }

  /** This tab's `text` of `draft`, which another tab changed, sent or removed, becomes a draft of its own; its id. */
  #keepText(draft: Draft, text: string, source = draft.id): string {
    const id = localId("draft");
    this.#keptFrom.set(id, source);
    this.#traySaved = false;
    this.#drafts.splice(this.#drafts.indexOf(draft) + 1, 0, {
      id, attemptId: localId("attempt"), pick: { ...draft.pick, withdraw: new AbortController() }, text, state: "draft", error: null,
      batchId: null, batchIndex: null, mayBeStored: false, mayBeStoredInEarlierBatch: false, evidence: draft.evidence,
    });
    return id;
  }

  #storedDrafts(): StoredDraft[] {
    return this.#drafts.map(({ id, text, attemptId, evidence, pick, superseded }) => ({
      // A pick without a page URL never becomes a draft.
      id, text, attemptId, evidence, target: pick.target, pageUrl: pick.pageUrl!, activeVariants: pick.activeVariants, superseded,
    }));
  }

  /**
   * Adds the project's stored drafts to the tray, once for each project the bar is given: the ones a reload left behind.
   * Drafts already in the tray stay in it when the project changes, and are stored with the new project from then on.
   */
  #restoreDrafts(): void {
    this.#moves.push({ project: this.#project, held: new Map(this.#drafts.map(({ id, text }) => [id, text])), removed: new Set(), evidence: this.#evidence });
    this.#inTurn(this.#restoreTray);
  }

  readonly #restoreTray = (): void => {
    // A removal asked for after this must not find its draft loaded again.
    if (this.#waitingWork.delete(this.#storeTray)) this.#storeTray();
    // One after the other, so the drafts of a project the bar only passed through come along too.
    for (let move = this.#moves.shift(); move; move = this.#moves.shift()) this.#moveTray(move);
  };

  /** Moves the tray to the project `target`, and adds its stored drafts, except the ones removed since it was asked for. */
  #moveTray({ project: target, held: before, removed, evidence }: {
    project: string | null; held: ReadonlyMap<string, string>; removed: ReadonlySet<string>; evidence: boolean;
  }): void {
    const previous = this.#draftStore;
    if (previous && previous.project === target) return;
    // What other tabs did in the earlier project comes along, and a project the tray never left keeps what it knew.
    this.#syncDrafts();
    const store = [...this.#movingFrom, ...this.#owing].find(({ project }) => project === target) ?? new DraftStore(target);
    this.#draftStore = store;
    const held = new Map(this.#drafts.map(({ id, text }) => [id, text]));
    // What the tray held when the change was asked for and no longer does: removed, or edited since.
    // A cancelled one that is still stored is another tab's version.
    const replaced = new Map([...before].filter(([id, text]) =>
      (removed.has(id) && !this.#cancelled.has(id)) || (held.get(id) ?? text) !== text));
    // Nor one that left before, while its mark still waits to be stored there.
    for (const id of this.#left.keys()) {
      const text = store.textOf(id);
      if (text !== undefined && store.holdsAsKnown(id)) replaced.set(id, text);
    }
    const restored = store.load(MAX_DRAFTS - this.#drafts.length, new Set(held.keys()), replaced, this.#left, this.#cancelled).map((stored): Draft => {
      const attached = stored.evidence && evidence && !this.#evidenceRemoved.has(stored.id);
      // Turned off, it is removed like with the button: it says so when the stored one cannot be changed.
      if (stored.evidence && !attached) this.#evidenceRemoved.add(stored.id);
      // Another text of one that left the tray is a draft again; the store still has the first one to mark.
      this.#left.delete(stored.id);
      return {
        id: stored.id,
        // Without its evidence a draft is a new attempt, as when evidence is turned off.
        attemptId: stored.evidence && !attached ? attemptWithoutEvidence(stored.attemptId) : stored.attemptId,
        pick: restoredPick(stored),
        text: stored.text, state: "draft", error: null, batchId: null, batchIndex: null,
        mayBeStored: false, mayBeStoredInEarlierBatch: false, evidence: attached, superseded: stored.superseded,
      };
    });
    this.#drafts = [...restored, ...this.#drafts];
    if (previous) this.#movingFrom.push(previous);
    this.#movingFrom = this.#movingFrom.filter(({ project }) => project !== target);
    this.#owing = this.#owing.filter((each) => each !== store);
    // The project may hold another text of a draft moved to it.
    this.#syncDrafts();
    this.#saveDrafts();
    // The user may be in the panel already, when the turn came late.
    if (restored.length > 0) this.#renderDrafts(true);
  }

  /** The revisions the draft `id` was last stored as, as far as this tab knows. */
  #storedRevisions(id: string): string[] {
    return [...this.#stores, ...this.#owing].flatMap((store) => store.revisionOf(id) ?? []);
  }

  /** `draft` as it is now, for when it is sent or removed. */
  #departure({ id, text, attemptId, evidence, superseded }: Draft, sent: boolean): DepartedDraft {
    return { id, text, attemptId, evidence, sent, superseded, storedAs: this.#storedRevisions(id) };
  }

  /** The draft was removed or sent here: a project the tray has yet to move to must not bring it back. */
  #leftTray(departed: DepartedDraft): void {
    for (const { removed } of this.#moves) removed.add(departed.id);
    this.#left.set(departed.id, departed);
    this.#cancelled.delete(departed.id);
  }

  /** `draft` was sent, as it was posted: it leaves the tray and storage. */
  #draftSent(draft: Draft): void {
    this.#drafts = this.#drafts.filter((each) => each !== draft);
    // Since the post it may have got another tab's newer attempt, which was not sent, or an id of its own.
    const departed = { ...(draft.posted ?? this.#departure(draft, true)), id: draft.id, superseded: draft.superseded };
    this.#leftTray(departed);
    this.#sent.push(departed);
    // At once: the turn that stores its mark may have to wait.
    this.#sentHolds.set(departed, holdSent(departed.attemptId, departed.id));
    this.#saveDrafts();
  }

  /** `draft` was sent or removed by another tab. */
  #withdrawGone(draft: Draft): void {
    for (const store of [...this.#stores, ...this.#owing]) store.forget(draft.id);
    this.#withdrawDraft(draft);
  }

  /** Takes `draft` out of the tray, and out of the batch it was numbered in. */
  #withdrawDraft(draft: Draft): void {
    this.#drafts = this.#drafts.filter((each) => each !== draft);
    draft.pick.withdraw.abort();
    if (!draft.batchId) return;
    // A withdrawn draft no longer counts toward its batch; once none of the batch is left, the batch is forgotten.
    // One that may be stored already still counts: the batch may hold it.
    const batch = this.#batches.get(draft.batchId);
    if (batch && !draft.mayBeStored) batch.size -= 1;
    // Its copy may be in a store: the next Send all checks that store before going on with the batch there.
    if (batch && draft.mayBeStored) {
      batch.uncertain = true;
      if (draft.batchIndex !== null) batch.withdrawn.add(draft.batchIndex);
    }
    if (!this.#drafts.some((each) => each.batchId === draft.batchId)) this.#batches.delete(draft.batchId);
  }

  /** Takes the draft `id` out of the tray; `cancelled` when it was only kept for an edit that is cancelled. */
  #removeDraft(id: string, cancelled = false): void {
    if (this.#sendingBatch) return;
    const index = this.#drafts.findIndex((draft) => draft.id === id);
    if (index < 0) return;
    const draft = this.#drafts[index]!;
    this.#withdrawDraft(draft);
    this.#leftTray(this.#departure(draft, false));
    if (cancelled) this.#cancelled.add(id);
    this.#saveDrafts();
    this.#picker.mark(null);
    this.#renderDrafts();
    this.#announce("Draft removed.");
    // Focus goes to the next draft's Remove (or the previous one's), or to the panel when the tray is empty.
    const next = this.#drafts[Math.min(index, this.#drafts.length - 1)];
    const button = next
      ? this.#tray.element.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(next.id)}"] [data-role=draft-remove]`)
      : null;
    (button ?? this.#panelClose).focus();
  }

  /** `draft` goes without evidence: a new attempt, so a copy already filed with it does not stand in for the draft without. */
  #takeEvidenceOff(draft: Draft): void {
    draft.evidence = false;
    draft.attemptId = attemptWithoutEvidence(draft.attemptId);
    this.#evidenceRemoved.add(draft.id);
  }

  /** Removes a draft's evidence: Send all posts it without. */
  #removeDraftEvidence(id: string): void {
    const draft = this.#drafts.find((each) => each.id === id);
    if (!draft || this.#sendingBatch || !(draft.evidence || this.#evidenceStuck.has(id))) return;
    if (draft.evidence) this.#takeEvidenceOff(draft);
    this.#saveDrafts();
    // Said only once it is stored, in the turn after the save's: a Send all in another tab goes by what is stored.
    inDraftsTurn(() => {
      this.#removeStoredEvidence();
      if (this.#evidenceStuck.has(id)) {
        this.#announce(EVIDENCE_STUCK);
        return;
      }
      // In place, so a draft being edited keeps its editor; the button goes with the evidence, and focus on it moves to
      // the same draft's Remove.
      this.#refreshDraftEvidence();
      this.#announce("Evidence removed from the draft.");
    });
  }

  #editDraft(id: string, text: string): void {
    const draft = this.#drafts.find((each) => each.id === id);
    if (!draft || this.#sendingBatch || text.trim().length === 0) return;
    if (text !== draft.text) {
      draft.superseded = [...new Set([...(draft.superseded ?? []), ...this.#storedRevisions(id)])];
      draft.attemptId = localId("attempt");
      draft.text = text;
      // Keep the posted revision on an unchanged Save, which may follow another tab's edit.
      if (draft.posted) draft.posted = this.#departure(draft, true);
    }
    this.#saveDrafts();
    this.#renderDrafts();
    this.#tray.element.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(id)}"] [data-role=draft-edit]`)?.focus();
  }

  /**
   * Posts every draft, in tray order, as one batch: each with the same `batchId` and the batch's size, its screenshot or
   * the reason there is none, and the evidence from 30 s before Send all was pressed to 5 s after for the drafts that keep
   * theirs (posting waits those 5 s). A sent draft leaves the tray; a failed one stays with its reason and its batch,
   * and Send all retries it in that batch, together with drafts added since, with the evidence of that Send all. A
   * draft added while a batch is being sent waits for the next Send all.
   */
  async #sendAll(): Promise<void> {
    this.#syncDrafts();
    if (this.#sendingBatch || this.#drafts.length === 0) return;
    const connection = this.#connection;
    const problem = this.#sendProblem(this.#drafts[0]!.pick);
    if (!connection || problem) {
      this.#batchError = problem;
      this.#renderDrafts(true);
      return;
    }
    const tray = [...this.#drafts];
    // Nothing in the tray can change while the batch is checked and sent.
    this.#sendingBatch = true;
    this.#batchError = null;
    // The batch's evidence window is anchored now, when Send all is pressed; every draft that keeps its evidence gets it.
    const evidence = this.#evidence && tray.some((draft) => draft.evidence)
      ? new EvidenceCapture(pageEvidence(), { onSettle: () => this.#refreshDraftEvidence() })
      : null;
    const batchEvidence = evidence ? { capture: evidence, drafts: new Set(tray) } : null;
    this.#batchEvidence = batchEvidence;
    this.#renderDrafts(true);
    let plan;
    try {
      plan = await planBatch(this.#batches, tray, (id) => connection.batchFeedback(id), () => localId("batch"));
    } catch (error) {
      this.#sendingBatch = false;
      evidence?.remove();
      if (this.#batchEvidence === batchEvidence) this.#batchEvidence = null;
      if (!(error instanceof BatchCheckError)) throw error;
      this.#batchError = `Could not check which comments of this batch the daemon already has (${error.message}). Nothing was sent; Send all checks again.`;
      this.#renderDrafts(true);
      this.#announce(this.#batchError);
      return;
    }
    const { id: batchId, batch, send: submitted } = plan;
    /** The size each stored comment of the batch was seen to carry in this Send all: the rest may carry an older one. */
    const seenSizes = new Map<string, number | undefined>(plan.records.map((record) => [record.id, record.batchSize]));
    // Sent before, and the store shows it took them: they leave the tray as sent.
    // The inbox lists them again rather than taking the lookup's copies, which an event may already have overtaken.
    for (const { draft } of plan.stored) this.#draftSent(draft);
    if (plan.stored.length > 0 && this.#connection === connection) connection.refresh();
    let size = postedSize(batch);
    /** A comment came back as filed in an earlier batch: the comments sent are not all in this one. */
    let split = plan.split;
    let ungrouped = false;
    /** The daemon refused to continue the batch: its store no longer holds the batch's stored comments. */
    let changed: string | null = null;
    let sent = 0;
    /** The drafts another tab sent or removed meanwhile, which are not sent. */
    let withdrawn = 0;
    for (const draft of submitted) {
      if (changed !== null) {
        // Not posted: it would be refused the same way. Send all sends it in a new batch.
        draft.state = "failed";
        draft.error = changed;
        continue;
      }
      draft.state = "sending";
      draft.error = null;
      this.#renderDrafts(true);
      try {
        const [screenshot] = await Promise.all([draft.pick.screenshot, draft.evidence ? evidence?.ready() : undefined]);
        // Another tab may have edited, sent or removed it, or its evidence, since Send all was pressed.
        this.#dropLost();
        /** Posts the draft as it is stored now; `null` when it is gone. Nothing waits between the last read and the post. */
        const post = async (elsewhere: readonly string[]) => {
          const mine = this.#storedDrafts().filter(({ id }) => id === draft.id);
          // With no store yet, the stored drafts are still waiting to be restored: no other tab knows this one.
          const [now] = this.#draftStore?.sync(mine) ?? mine;
          if (now) this.#takeOver(draft, now);
          // The last word on whether it goes, and with evidence. One another tab sent may still be stored, unmarked.
          if (this.#dropLost().has(draft.id) || wasSent(draft.attemptId, elsewhere, draft.id)) {
            this.#withdrawGone(draft);
            return null;
          }
          // Read now, right before the post: removed, or evidence turned off, while it was being collected, the screenshot
          // taken or an earlier draft posted, it goes without (a removed capture stays removed if evidence is turned on).
          const snapshot = draft.evidence && this.#evidence ? evidence?.snapshot ?? null : null;
          draft.posted = this.#departure(draft, true);
          return connection.sendFeedback(this.#feedbackDraft(draft.pick, draft.text, screenshot, snapshot,
            { id: batchId, size, index: draft.batchIndex!, continues: batchAnchor(batch) }, draft.attemptId),
            screenshot.ok ? screenshot.png : null, snapshot?.file ?? null);
        };
        // With evidence, a removal that still waits to be stored in another tab counts too, and none is stored, or said to
        // be, between the last read and the post. A page that closes meanwhile posts nothing.
        const feedback = await (draft.evidence ? afterOtherDraftsTurns(post) : withSentAttempts(post));
        if (!feedback) {
          size = postedSize(batch);
          withdrawn += 1;
          continue;
        }
        // A daemon from before batches stores the comment but drops its batch. One that already filed this draft, from
        // a send still arriving when an earlier Send all gave up on it, answers with that item, in its own batch.
        if (feedback.batchId === undefined) ungrouped = true;
        else if (feedback.batchId === batchId) {
          batch.stored.set(feedback.id, draft.batchIndex!);
          seenSizes.set(feedback.id, feedback.batchSize);
        }
        else {
          // It is in that other batch, so this one holds one comment fewer: the comments still to post say so.
          batch.size -= 1;
          size = postedSize(batch);
          split = true;
        }
        if (this.#connection === connection) this.#threads.merge(feedback);
        this.#draftSent(draft);
        sent += 1;
      } catch (error) {
        draft.state = "failed";
        draft.error = (error as Error).message;
        // Only for this attempt's batch: switching to another daemon meanwhile has taken the draft out of it, while a
        // reconnection to the same daemon leaves it there, where the comment may be stored.
        if (error instanceof DaemonRequestError && error.mayBeStored && draft.batchId === batchId) {
          draft.mayBeStored = true;
          // Asked at once, so the comments after it continue from it if it was stored, and are not posted unguarded.
          const copy = await connection.batchFeedback(batchId).then((records) => storedCopy(draft, records), () => null);
          // A daemon that drops batches files each comment on its own, so the rest are sent as before.
          if (!copy && batchAnchor(batch) === null && !ungrouped) {
            // Nothing in the store shows where the batch is, so nothing after it is posted unguarded under its id.
            changed = "Not sent yet: an earlier comment of this batch got no answer, and the daemon's store could not show it was stored. Send all checks the store again before sending it.";
          }
          if (copy) {
            draft.state = "draft";
            draft.error = null;
            draft.mayBeStored = false;
            batch.stored.set(copy.id, draft.batchIndex!);
            seenSizes.set(copy.id, copy.batchSize);
            if (this.#connection === connection) connection.refresh();
            this.#draftSent(draft);
            sent += 1;
            continue;
          }
        }
        if (error instanceof DaemonRequestError && error.code === "batch_changed") {
          changed = "Not sent: the daemon's feedback store no longer has this batch's earlier comments (it was cleared or replaced). Send all checks the store again, and starts a new batch if it has none of this one.";
          draft.error = changed;
        }
      }
    }
    // The batch is all sent, but a stored comment may still say it holds more (stored before a draft was withdrawn, or
    // before one turned out to be in an earlier batch): only a size update corrects it. Kept across a daemon switch;
    // a daemon that cannot record it leaves the agent to wait out the batch, as before.
    const final = postedSize(batch);
    // A comment seen without a size (from a bar before batch sizes) has none to correct; one not seen may carry any.
    const stale = (id: string) => !seenSizes.has(id) || (seenSizes.get(id) !== undefined && seenSizes.get(id) !== final);
    if (submitted.length === sent + withdrawn && !ungrouped && [...batch.stored.keys()].some(stale)) {
      this.#pendingSizes.set(batchId, final);
    }
    // Through the connection current now: one opened during this Send all has already passed its own chance to start it.
    const current = this.#connection;
    if (current) await this.#recordSizes(current);
    this.#sendingBatch = false;
    // A draft left in the tray opens a new window at the next Send all.
    if (this.#batchEvidence === batchEvidence) this.#batchEvidence = null;
    const failed = submitted.length - sent - withdrawn;
    sent += plan.stored.length;
    if (failed === 0) this.#batches.delete(batchId);
    // The store did not show the batch: the next Send all decides from its records, keeping the places of drafts whose
    // copies it may hold, and starts a new batch if it has none of the batch.
    if (changed !== null && this.#batches.get(batchId) === batch) {
      batch.stored.clear();
      batch.uncertain = true;
    }
    if (ungrouped) {
      // The daemon drops batches, so what is left is not part of one either: a retry starts afresh.
      this.#batches.delete(batchId);
      for (const draft of this.#drafts) {
        if (draft.batchId !== batchId) continue;
        draft.batchId = null;
        draft.batchIndex = null;
        // A copy it may hold is in no batch the next send can look up: the user checks for it, as after a new batch.
        draft.mayBeStoredInEarlierBatch ||= draft.mayBeStored;
        draft.mayBeStored = false;
      }
    }
    // A send that got no clear answer may have been stored: the user checks the inbox before sending it again.
    const unconfirmed = submitted.filter((draft) =>
      draft.state === "failed" && (draft.mayBeStored || draft.mayBeStoredInEarlierBatch)
    ).length;
    const refused = failed - unconfirmed;
    const where = ungrouped ? "" : changed !== null ? " once the store is checked" : " in the same batch";
    const notSent = [
      refused ? `${refused} of ${submitted.length} not sent; Send all tries ${refused === 1 ? "it" : "them"} again${where}.` : "",
      unconfirmed ? `${unconfirmed} may already be stored; check the inbox before sending ${unconfirmed === 1 ? "it" : "them"} again.` : "",
    ].filter(Boolean).join(" ");
    const old = ungrouped
      ? "The daemon is older than the draft tray, so the comments were filed one by one, not as a batch. Restart the dev server to update it."
      : "";
    this.#batchError = [notSent, old].filter(Boolean).join(" ") || null;
    this.#picker.mark(null);
    this.#renderDrafts(true);
    if (this.#batchError) {
      this.#announce(this.#batchError);
    } else {
      // A full batch sends the rest in a new one, apart from the comments the store already had.
      this.#announce(`Sent ${sent} ${sent === 1 ? "comment" : "comments"}${split ? "" : " as one batch"}.`);
      // Focus moves into the inbox only if it was still in the panel (the tray's re-render keeps it there); a user who
      // went on to write a comment or back to the page keeps it.
      const focused = this.#root.activeElement;
      const inPanel = focused !== null && this.#panel.contains(focused);
      if (this.#state.panel === "drafts" && this.#drafts.length === 0) {
        this.#openPanel("inbox", false);
        if (inPanel && !this.#panel.hidden) this.#threads.focusFirst();
      }
    }
  }

  /**
   * Posts the user's reply on a thread that needs info. Like a status change, the stream announces the reply. When the
   * outcome is unknown, the connection has already listed the threads again.
   */
  async #reply(id: string, text: string): Promise<void> {
    const connection = this.#connection;
    if (!connection) throw new Error("The bar is not connected to the Iterbar daemon.");
    await connection.reply(id, text);
    // The answer is not merged, for the reason #setStatuses gives; a listing reconciles anything the stream missed.
    if (this.#connection === connection) connection.refresh();
  }

  /** Shows "Chat with an agent" only after the daemon advertises it. */
  #syncChatButton(): void {
    const hidden = !this.#agent.available;
    if (this.#chatButton.hidden === hidden) return;
    this.#chatButton.hidden = hidden;
    this.#layout();
  }

  #returnChatFocus(): void {
    const focused = this.#root.activeElement;
    if (focused === this.#chatButton || (this.#shownPanel === "chat" && this.#panel.contains(focused))) {
      this.#logo.focus();
    }
  }

  /** Sets `status` on each thread through the daemon, merging what it answers; rejects saying how many failed. */

  async #setStatuses(ids: readonly string[], status: FeedbackStatus): Promise<void> {
    const connection = this.#connection;
    if (!connection) throw new Error("The bar is not connected to the Iterbar daemon.");
    const results = await Promise.allSettled(ids.map((id) => connection.setStatus(id, status)));
    const failed = results.filter((result) => result.status === "rejected");
    // The answers are not merged as they are: a reply the event stream already delivered can share the answer's
    // updatedAt (the store's timestamps are milliseconds), and the older answer would replace it. The daemon announces
    // each change on the stream; a listing reconciles anything the stream missed.
    if (results.some((result) => result.status === "fulfilled") && this.#connection === connection) connection.refresh();
    if (failed.length > 0) {
      const reason = ((failed[0] as PromiseRejectedResult).reason as Error).message;
      throw new Error(`${failed.length} of ${ids.length} could not be changed. ${reason}`);
    }
  }

  /** Deletes each thread through the daemon; resolves with the ones that failed and why, so the rest go at once. */
  async #deleteThreads(ids: readonly string[]): Promise<{ failed: readonly string[]; message: string | null }> {
    const connection = this.#connection;
    if (!connection) return { failed: ids, message: "The bar is not connected to the Iterbar daemon, so nothing was deleted." };
    const results = await Promise.allSettled(ids.map((id) => connection.deleteFeedback(id)));
    // The daemon deleted each item's chat with the built-in agent along with it.
    results.forEach((result, index) => {
      if (result.status === "fulfilled") this.#agent.forget(ids[index] ?? "");
    });
    const failed = ids.filter((_id, index) => results[index]!.status === "rejected");
    if (failed.length === 0) return { failed, message: null };
    const reason = ((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason as Error).message;
    return { failed, message: `${failed.length} of ${ids.length} could not be deleted. ${reason}` };
  }

  #draftViews(): DraftView[] {
    return this.#drafts.map((draft) => ({
      id: draft.id, label: draft.pick.label, text: draft.text, state: draft.state,
      // Before why it was not sent: the evidence is still out there.
      error: this.#evidenceStuck.has(draft.id) ? EVIDENCE_STUCK : draft.error, evidence: this.#draftEvidence(draft),
      elementMissing: draft.pick.element === null && this.#pins.draftElement(draft.id) === null,
    }));
  }

  /** What a draft shows about its evidence: its window opens at Send all, and is being sent when the draft is. */
  #draftEvidence(draft: Draft): DraftView["evidence"] {
    // One still stored with evidence keeps the button that removes it.
    if (!draft.evidence) return this.#evidenceStuck.has(draft.id) ? { state: "pending" } : null;
    const batch = this.#batchEvidence;
    // Drafts added while a batch is being sent wait for the next Send all, and its window.
    if (!batch?.drafts.has(draft)) return { state: "pending" };
    const { capture } = batch;
    if (capture.state === "removed") return null;
    return { state: capture.state, eventCount: capture.eventCount };
  }

  /** Updates the drafts' evidence lines only, so a draft being edited keeps its editor. */
  #refreshDraftEvidence(): void {
    this.#tray.refreshEvidence(this.#draftViews());
  }

  /**
   * Renders the tray. With `keepFocus` (Send all's renders), focus that was in the panel stays there: Send all is
   * disabled while a batch is sent and hidden once the tray empties, and a sent draft's row goes, so focus on any of
   * them moves to the panel's Close button. Other callers place focus themselves.
   */
  #renderDrafts(keepFocus = false): void {
    const focused = this.#root.activeElement;
    const inPanel = keepFocus && focused !== null && this.#panel.contains(focused);
    // Before the tray, which says which drafts have no element on the page.
    this.#pins.updateDrafts(this.#drafts.map(({ id, pick }) => ({
      id, element: pick.element, target: pick.target, pageUrl: pick.pageUrl!, activeVariants: [...pick.activeVariants],
    })));
    this.#tray.render(this.#draftViews(), this.#sendingBatch, this.#batchError);
    if (inPanel && !this.#panel.hidden && !this.#usableInPanel(this.#root.activeElement)) this.#panelClose.focus();
    this.#renderCounts();
    // The settings' Clear drafts follows the drafts and whether a batch is being sent.
    if (this.#state.panel === "settings") this.#renderSettings(false);
  }

  /** Whether `element` is a control in the open panel that can still take keys: in it, rendered and not disabled. */
  #usableInPanel(element: Element | null): boolean {
    if (element === null || !this.#panel.contains(element) || !isRendered(element)) return false;
    return !(element as Element & { disabled?: boolean }).disabled;
  }

  /** Updates the toolbar's open-feedback count from the inbox. */
  #renderCounts(): void {
    // The inbox renders once while it is being constructed, before it is assigned.
    if (!this.#threads) return;
    const open = this.#threads.openCount;
    const drafts = this.#drafts.length;
    this.#openCount.textContent = String(open);
    this.#openCount.hidden = open === 0;
    this.#draftCount.textContent = String(drafts);
    this.#draftCount.hidden = drafts === 0;
    this.#inboxTabCount.textContent = String(open);
    this.#draftsTabCount.textContent = String(drafts);
    this.#draftsTab.setAttribute("aria-label", `Drafts, ${drafts} not sent`);
    this.#inboxTab.setAttribute("aria-label", `Inbox, ${open} open`);
    const parts = [open ? `${open} open` : "", drafts ? `${drafts} ${drafts === 1 ? "draft" : "drafts"}` : ""].filter(Boolean);
    this.#inboxButton.setAttribute("aria-label", parts.length ? `Inbox, ${parts.join(", ")}` : "Inbox");
    tip(this.#inboxButton, parts.length ? `Inbox: ${parts.join(", ")}` : "Inbox", null,
      drafts ? "Sent comments with your agent's replies, and the drafts waiting to be sent together" : "Sent comments, their status and your agent's replies");
    this.#renderLogoTip();
  }

  /** The logo's tooltip: what clicking does, how to move it, and (collapsed) what the hidden toolbar would show. */
  #renderLogoTip(): void {
    const expanded = this.#state.expanded;
    const open = this.#threads?.openCount ?? 0;
    const status = STATUS_TEXT[(this.#dock?.dataset.status ?? "unconfigured") as ConnectionStatus["kind"]] ?? "";
    const parts = [open ? `${open} open in the inbox` : "", status].filter(Boolean).join(" · ");
    this.#logo.setAttribute("aria-label", expanded ? "Iterbar: collapse the toolbar" : "Iterbar: expand the toolbar");
    this.#logo.setAttribute("aria-expanded", String(expanded));
    tip(this.#logo, expanded ? "Collapse Iterbar" : "Expand Iterbar", this.#toggleKeys, `${parts ? `${parts}. ` : ""}Drag to move it.`);
    if (this.#tooltipFor === this.#logo) this.#showTooltip(this.#logo);
  }

  #onSlots(slots: readonly SlotState[]): void {
    this.#slotCount.textContent = String(slots.length);
    this.#slotCount.hidden = slots.length === 0;
    this.#variantsButton.toggleAttribute("data-has", slots.length > 0);
    this.#pins.setActiveVariants(slots.map((slot) => ({ slot: slot.slot, variant: slot.activeVariant })));
    this.#variantsButton.setAttribute("aria-label", slots.length ? `Variants, ${slots.length} ${slots.length === 1 ? "slot" : "slots"}` : "Variants");
    this.#queueReport(slots);
  }

  #settingsWasOpen = false;

  /** Renders the settings sheet with what the bar knows now; `refreshInfo` asks the daemon for its details again. */
  #renderSettings(refreshInfo: boolean): void {
    const { x, theme, shortcuts, screenshots, pins } = this.#state;
    this.#settings.render({
      values: { x, theme, shortcuts, screenshots, pins },
      connected: this.#connectionKind === "connected",
      connectionLabel: STATUS_TEXT[this.#connectionKind],
      threadCount: this.#threads.threads.length,
      draftCount: this.#drafts.length,
      sending: this.#sendingBatch,
      devServer: this.#devServer,
    }, refreshInfo);
  }

  #requireConnection(): DaemonConnection {
    if (!this.#connection) throw new Error("The bar is not connected to the Iterbar daemon.");
    return this.#connection;
  }

  /** Asks the daemon to stop, and waits (a few seconds at most) until the bar has seen it go. */
  async #stopDaemon(): Promise<void> {
    await this.#requireConnection().shutdown();
    const until = Date.now() + 5000;
    while (this.#connectionKind === "connected" && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
  }

  /**
   * Asks the dev server for the daemon again (it starts one when none runs) and connects to what it answers. `current`
   * says whether the settings action that asked is still theirs; nothing is applied once it isn't.
   */
  async #startDaemon(current: () => boolean = () => true): Promise<void> {
    const dev = this.#devServer;
    if (!dev) throw new Error("This page has no Iterbar dev-server plugin to start the daemon.");
    const project = this.#project;
    const before = connectionKey(this.#daemonUrl, this.#token);
    const config = await dev.reconnect();
    // Set up again meanwhile (another dev server, project or daemon, even one switched back since: the action was voided
    // then): this answer is for the bar as it was.
    if (!current() || this.#devServer !== dev || this.#project !== project || connectionKey(this.#daemonUrl, this.#token) !== before) {
      throw new Error("The bar was set up again meanwhile; nothing was changed.");
    }
    if (!config.daemonUrl || !config.token) throw new Error("The dev server could not start the daemon. Its terminal says why.");
    if (config.about) this.devServer = { ...dev, about: config.about };
    const expected = connectionKey(config.daemonUrl, config.token);
    // This change of daemon is the action's own: the settings keep it running. The same daemon as now (the dev server
    // still has it) makes no change, so nothing is announced.
    if (expected !== before) this.#settings.expectOwnReconnect();
    this.daemonUrl = config.daemonUrl;
    this.token = config.token;
    // Connected to that daemon, not just to whatever the bar talks to by then.
    const until = Date.now() + 5000;
    const connected = () => this.#connectionKey === expected && this.#connectionKind === "connected";
    while (!connected() && Date.now() < until) {
      await new Promise((done) => setTimeout(done, 100));
      if (this.#connectionKey !== null && this.#connectionKey !== expected && this.#connectionKey !== before) {
        throw new Error("The bar was set up again meanwhile.");
      }
    }
    if (!connected()) throw new Error("The daemon started, but the bar has not connected to it yet.");
  }

  /** The dev server that mounted the bar, for the settings (daemon controls, versions) and the setup steps. */
  get devServer(): DevServerLink | null {
    return this.#devServer;
  }

  set devServer(value: DevServerLink | null) {
    // Another dev server (a remount), not the same one with fresh versions: a settings action begun with the earlier
    // one is void.
    if (value?.reconnect !== this.#devServer?.reconnect) this.#settings?.voidAction();
    this.#devServer = value;
    this.#agentHelp.cli = value?.about?.cli ?? null;
    if (this.#state.panel === "settings") this.#renderSettings(false);
  }

  /** Says `text` to screen readers through a polite live region. */
  #announce(text: string): void {
    this.#announcer.textContent = "";
    if (!text) return;
    // A fresh text node in a later task, so the same message twice is read twice.
    setTimeout(() => {
      this.#announcer.textContent = text;
    }, 50);
  }

  /**
   * The stored panel shows once its controls are available. The Dev sheet stays while a hot update unregisters and
   * registers the page's controls again.
   */
  get #shownPanel(): PanelName | null {
    const { panel } = this.#state;
    if (panel === "chat" && !this.#agent.available) return null;
    return panel === "dev" && !this.#devSeen ? null : panel;
  }

  #togglePanel(panel: PanelName): void {
    if (this.#state.panel === panel && !this.#panel.hidden) this.#closePanel(false);
    else this.#openPanel(panel, false);
  }

  #openPanel(panel: PanelName, focus: boolean): void {
    if (panel === "chat" && !this.#agent.available) return;
    if (panel === "dev") this.#dev.refresh();
    this.#saveState({ ...this.#state, panel });
    if (focus && !this.#panel.hidden) this.#panelClose.focus();
  }

  /** Closes the panel; with `refocus`, focus goes back to the toolbar button that opens it. */
  #closePanel(refocus: boolean): void {
    const panel = this.#shownPanel;
    if (panel === null) return;
    this.#saveState({ ...this.#state, panel: null });
    if (!refocus) return;
    // The toolbar may have collapsed with the panel (it was opened from a comment pin): then the logo takes focus.
    const button = this.#panelButton(panel);
    (isRendered(button) ? button : this.#logo).focus();
  }

  #panelButton(panel: PanelName): HTMLButtonElement {
    switch (panel) {
      case "drafts":
      case "inbox": return this.#inboxButton;
      case "variants": return this.#variantsButton;
      case "dev": return this.#devButton;
      case "settings": return this.#settingsButton;
      case "agent": return this.#helpButton;
      case "chat": return this.#chatButton;
    }
  }

  /** Shows the crosshair on the page while this bar is picking. */
  #setCrosshair(on: boolean): void {
    if (on) {
      this.#removeCrosshair ??= installCrosshair(document);
    } else {
      this.#removeCrosshair?.();
      this.#removeCrosshair = null;
    }
  }

  readonly #onUrlChange = (): void => {
    // Pins belong to the page they were left on.
    this.#pins.update(this.#threads.threads, this.#threads.supportsDelivery);
    this.#slots.pageChanged();
    // Requests made before the navigation are refused; the page registers again at its new URL.
    this.#agentRuns.announce();
    if (this.#slotsForReport && reportPageUrl(location.href) !== this.#reportedUrl) this.#queueReport(this.#slotsForReport);
  };

  /** Follows single-page navigation through the Navigation API, or by polling `location` without it. */
  #watchUrl(on: boolean): void {
    const navigation = (globalThis as { navigation?: NavigationTarget }).navigation;
    if (navigation && typeof navigation.addEventListener === "function") {
      if (on) navigation.addEventListener("currententrychange", this.#onUrlChange);
      else navigation.removeEventListener("currententrychange", this.#onUrlChange);
      return;
    }
    if (this.#urlPoll) clearInterval(this.#urlPoll);
    this.#urlPoll = on ? setInterval(this.#onUrlChange, URL_POLL_MS) : null;
  }

  /**
   * Shows the toolbar in the top layer, outside every page stacking context and containing block, so a `transform`,
   * `filter`, `opacity`, `contain` or `will-change` on an ancestor cannot move, clip or hide it. Removing the element
   * from the page takes it out of the top layer, so this runs on every connect. Without popover support the toolbar
   * stays an ordinary fixed-position element.
   */
  #raise(): void {
    const dock = this.#dock;
    if (typeof dock.showPopover !== "function" || dock.matches(":popover-open")) return;
    try {
      dock.showPopover();
    } catch {
      // Left as a fixed-position element.
    }
  }

  /** The top layer still inherits `zoom`, so the toolbar, composer and pick layer apply the inverse of what the page gives them. */
  #fitZoom(): void {
    const zoom = (this.#zoomProbe as { currentCSSZoom?: number }).currentCSSZoom;
    if (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom <= 0) return;
    const inverse = zoom === 1 ? "" : String(1 / zoom);
    this.#dock.style.zoom = inverse;
    this.#composer.element.style.zoom = inverse;
    // The pick layer outlines viewport rectangles, so it cancels the inherited zoom too.
    this.#picker.setZoom(inverse);
    this.#pins.setZoom(inverse);
    this.#placeComposer();
  }

  /** Refits on every change of the page's zoom, which changes the probe's size in device pixels. */
  #watchZoom(): void {
    this.#fitZoom();
    if (this.#zoomObserver || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => this.#fitZoom());
    try {
      observer.observe(this.#zoomProbe, { box: "device-pixel-content-box" });
    } catch {
      // Without device-pixel boxes the zoom is fitted once per connect.
      return;
    }
    this.#zoomObserver = observer;
  }

  #queueReconnect(): void {
    if (this.#reconnectQueued) return;
    this.#reconnectQueued = true;
    queueMicrotask(() => {
      this.#reconnectQueued = false;
      if (this.isConnected) this.#reconnect();
    });
  }

  /** Opens a connection for the current URL and token, unless one for them is already open. */
  #reconnect(): void {
    const parsed = parseDaemonConfig(this.#daemonUrl, this.#token);
    const key = connectionKey(this.#daemonUrl, this.#token);
    if (this.#connection && key === this.#connectionKey) return;
    this.#connection?.stop();
    this.#connection = null;
    this.#agentRuns.disconnected();
    // Threads belong to the daemon that listed them; another daemon (or none) must not show them.
    if (key !== this.#connectionKey) {
      this.#returnChatFocus();
      this.#threads.clear();
      this.#threads.supportsDelivery = false;
      this.#updateNotice.update(null);
      // The page list came from the old daemon (or none): drop it, and any answer still on its way.
      this.#slots.resetPages();
    }
    this.#connectionKey = key;
    this.#agent.connect(parsed.ok ? parsed.config : null);
    if (this.#state.panel === "chat" && !this.#agent.available) this.#applyState();
    // Drafts waiting to be retried keep their batch: a daemon restarted with another port or token may serve the same
    // store, and the next Send all checks the store's records before continuing the batch there.
    // Whatever the settings showed or were about to do concerned the earlier daemon (also when there is none now).
    this.#settings.resetForConnection();
    if (!parsed.ok) {
      this.#renderStatus(parsed.status);
      return;
    }
    // The bar's own requests and WebSocket to its daemon are not evidence about the page.
    pageEvidence().ignoreDaemon(parsed.config.url);
    const connection = new DaemonConnection(parsed.config, {
      onStatus: (status) => {
        if (this.#connection !== connection) return;
        this.#renderStatus(status);
        // Each open socket is a new connection to the daemon, which then knows no registration of this page.
        if (status.kind === "connected") this.#agentRuns.connected();
        else this.#agentRuns.disconnected();
        // A page list asked for before the connection opened comes from this daemon now.
        if (status.kind === "connected" && this.#state.panel === "variants") void this.#slots.refreshPages();
        // A size update cut short by a daemon switch goes on through this connection.
        // At once, not after the backoff: #recordSizes waits for a run in flight and replaces a scheduled retry.
        if (status.kind === "connected" && this.#pendingSizes.size > 0) {
          this.#sizeDelay = SIZE_RETRY_MS;
          void this.#recordSizes(connection);
        }
      },
      onFeedback: (item): boolean => this.#connection === connection && this.#threads.merge(item),
      onFeatures: (features) => {
        if (this.#connection !== connection) return;
        this.#threads.supportsDelivery = features.includes("delivery");
        const chat = features.includes(AGENT_FEATURE);
        const wasAvailable = this.#agent.available;
        if (wasAvailable && !chat) this.#returnChatFocus();
        this.#agent.available = chat;
        if (this.#state.panel === "chat") {
          if (wasAvailable !== this.#agent.available) this.#applyState();
        } else if (this.#state.panel === "inbox") this.#agent.use();
      },
      onDeleted: (feedbackId) => {
        if (this.#connection === connection) this.#threads.remove(feedbackId);
      },
      onSlotsReported: () => {
        if (this.#connection === connection && this.#state.panel === "variants") void this.#slots.refreshPages();
      },
      onAnnouncement: (announcement) => {
        if (this.#connection === connection) {
          this.#updateNotice.update(announcement && { daemonUrl: parsed.config.url, announcement });
        }
      },
      onControlRequest: (request) => {
        if (this.#connection === connection) void this.#agentRuns.handle(request);
      },
      onListing: (items, touched): boolean => this.#connection !== connection || this.#threads.replace(items, touched),
      isComplete: (): boolean => this.#connection !== connection || this.#threads.complete,
    });
    this.#connection = connection;
    connection.start();
    // Pending sizes with nothing running or scheduled (the last retry found no daemon): tried through this one after
    // the first pause, or sooner once it opens its events.
    if (this.#pendingSizes.size > 0 && this.#sizeRun === null && this.#sizeRetry === null) this.#scheduleSizes(SIZE_RETRY_MS);
    if (this.#slotsForReport) this.#queueReport(this.#slotsForReport);
  }

  #renderStatus(status: ConnectionStatus): void {
    this.#connectionKind = status.kind;
    if (this.#state.panel === "settings") this.#renderSettings(status.kind === "connected");
    this.#status.dataset.status = status.kind;
    this.#statusDot.dataset.status = status.kind;
    this.#status.textContent = STATUS_TEXT[status.kind];
    this.#dock.dataset.status = status.kind;
    const detail = "message" in status ? status.message
      : status.kind === "unconfigured" ? "No daemon URL and token were given, so feedback is unavailable." : "";
    this.#detail.textContent = detail;
    this.#detail.hidden = !detail;
    this.#statusExplain.textContent = STATUS_DETAIL[status.kind];
    this.#helpButton.setAttribute("aria-label", `Help and setup. ${STATUS_TEXT[status.kind]}`);
    tip(this.#helpButton, "Help and setup", null, `${STATUS_TEXT[status.kind]}. How to connect your coding agent.`);
    if (this.#tooltipFor === this.#helpButton) this.#showTooltip(this.#helpButton);
    this.#pins.enabled = status.kind === "connected" || status.kind === "retrying" || status.kind === "connecting";
    this.#renderLogoTip();
  }

  #queueReport(slots: readonly SlotState[]): void {
    this.#slotsForReport = slots;
    if (this.#reportTimer || !this.#connection) return;
    this.#reportTimer = setTimeout(() => {
      this.#reportTimer = null;
      const pageUrl = reportPageUrl(location.href);
      if (!pageUrl || !this.#slotsForReport || !this.#connection) return;
      this.#reportedUrl = pageUrl;
      this.#connection.reportSlots(pageUrl, this.#slotsForReport);
    }, REPORT_DELAY_MS);
  }

  #setExpanded(expanded: boolean): void {
    if (expanded === this.#state.expanded) return;
    this.#saveState({ ...this.#state, expanded });
  }

  #saveState(state: BarState): void {
    this.#state = state;
    this.#applyState();
    try {
      localStorage.setItem(barStateStorageKey(this.#project), formatBarState(this.#state));
    } catch {
      // Without storage the state simply is not remembered.
    }
  }

  readonly #toggleKeys: string;

  #setVisiblePanel(panel: PanelName | null): void {
    this.#panel.hidden = panel === null;
    for (const name of ["inbox", "variants", "dev", "settings", "agent", "chat"] as const) {
      const open = name === "inbox" ? panel === "inbox" || panel === "drafts" : panel === name;
      this.#panelButton(name).setAttribute("aria-expanded", String(open));
    }
  }

  #revealPendingPin(): void {
    const reveal = this.#pendingPinReveal;
    if (!reveal) return;
    if (reveal.panel !== this.#state.panel) {
      this.#pendingPinReveal = null;
      return;
    }
    if (this.#panel.hidden) return;
    this.#pendingPinReveal = null;
    const focused = this.#root.activeElement;
    const moveFocus = !focused || !this.#composer.element.contains(focused);
    if (reveal.panel === "inbox") this.#threads.reveal(reveal.id, moveFocus);
    else this.#tray.reveal(reveal.id, moveFocus);
  }

  #applyState(): void {
    const { x, expanded } = this.#state;
    const panel = this.#shownPanel;
    this.#setPosition(x);
    this.#dock.toggleAttribute("data-expanded", expanded);
    this.#renderLogoTip();
    this.#agentHelp.agent = this.#state.agent;
    this.#setVisiblePanel(panel);
    this.#panelTitle.textContent = panel ? PANEL_TITLES[panel] : "";
    // Inbox and drafts show their tabs instead of a title; the title stays for assistive technology.
    const tabbed = panel === "inbox" || panel === "drafts";
    this.#tabs.hidden = !tabbed;
    this.#panelTitle.classList.toggle("sr-only", tabbed);
    this.#inboxTab.setAttribute("aria-selected", String(panel === "inbox"));
    this.#draftsTab.setAttribute("aria-selected", String(panel === "drafts"));
    this.#inboxTab.tabIndex = panel === "drafts" ? -1 : 0;
    this.#draftsTab.tabIndex = panel === "drafts" ? 0 : -1;
    this.#tray.element.hidden = panel !== "drafts";
    this.#threads.element.hidden = panel !== "inbox";
    if (panel === "inbox") this.#threads.refreshDeliveryAges(Date.now());
    this.#syncDeliveryClock();
    this.#slots.element.hidden = panel !== "variants";
    this.#dev.element.hidden = panel !== "dev";
    this.#agentHelp.element.hidden = panel !== "agent";
    this.#agent.element.hidden = panel !== "chat";
    this.#syncChatButton();
    this.#agent.theme = this.#state.theme;
    // The agent's threads are asked for once a sheet that shows them opens, never by a bar left closed.
    if (panel === "chat") this.#agent.show("chat");
    else if (panel === "inbox") this.#agent.use();
    this.#settings.element.hidden = panel !== "settings";
    if (panel === "settings") this.#renderSettings(this.#settingsWasOpen !== true);
    this.#settingsWasOpen = panel === "settings";
    // The colours the settings choose, on each of the bar's top-level boxes (the host's attributes are the page's).
    for (const box of [this.#dock, this.#composer.element]) box.dataset.theme = this.#state.theme;
    this.#pins.theme = this.#state.theme;
    this.#pins.visible = this.#state.pins;
    // Inbox, drafts, dev controls and setup open as a full-height sheet on the toolbar's side of the screen (see
    // #layout); variants as a popover above the toolbar.
    this.#panel.dataset.panel = panel ?? "";
    this.#panel.dataset.mode = panel === "variants" ? "popover" : "sheet";
    this.#connectionBox.hidden = panel !== "agent";
    if (panel === "variants") void this.#slots.refreshPages();
    this.#applyAwake();
    // Resolve a newly opened panel and composer together before either is painted.
    if (this.#composer.open) this.#placeComposer();
    else this.#revealPendingPin();
  }

  /**
   * Puts the logo at position `x` along the bottom edge (see {@link #layout}). Past two thirds the toolbar runs right
   * to left, so it expands away from the edge.
   */
  #setPosition(x: number): void {
    this.#dock.style.setProperty("--ib-x", String(x));
    this.#dock.dataset.align = x > 2 / 3 ? "end" : "start";
    this.#layout();
  }

  /**
   * Places the toolbar so its logo sits at the state's position, collapsed or expanded: the logo never moves when the
   * toolbar expands, and the rest grows away from it, kept inside the margins. The panel opens above, lined up with
   * the toolbar's start (its end when the toolbar runs right to left), and also kept inside the margins.
   */
  #layout(): void {
    if (!this.isConnected) return;
    const viewport = this.#viewport();
    const { anchor } = this.#anchor();
    const x = this.#drag?.moved ? positionForLeft(this.#dragLogoLeft - viewport.left, anchor, viewport.width) : this.#state.x;
    // Expanded, the toolbar grows from its logo toward the side it runs to (right, or left past two thirds). When it
    // does not fit there and fits on the other side, it runs the other way; when it fits on neither, it wraps within
    // the larger room. Either way the logo stays where it is.
    const logoLeft = leftForPosition(x, anchor, viewport.width);
    const rightRoom = viewport.width - BAR_MARGIN_PX - logoLeft;
    const leftRoom = logoLeft + anchor - BAR_MARGIN_PX;
    let end = x > 2 / 3;
    // With Variants open, the toolbar and the popover above it have one width: the toolbar's, at least the popover's
    // smallest useful width.
    const matched = !this.#panel.hidden && this.#panel.dataset.mode === "popover";
    this.#dock.style.minWidth = matched ? `${Math.min(VARIANTS_MIN_WIDTH_PX, viewport.width - 2 * BAR_MARGIN_PX)}px` : "";
    this.#dock.toggleAttribute("data-matched", matched);
    // Collapsed, the toolbar is its logo alone, or the logo with an agent's notice or the chip of a held reload.
    const wide = this.#dock.hasAttribute("data-awake") || this.#reloadHold.waiting || this.#updateNotice.showing;
    if (wide) {
      this.#dock.style.maxWidth = "";
      this.#dock.removeAttribute("data-narrow");
      let natural = this.#dock.getBoundingClientRect().width;
      // Too narrow for the whole toolbar on either side: text labels go (each control keeps its name for assistive
      // technology and its tooltip), so every control can fit a row.
      if (natural > Math.max(leftRoom, rightRoom)) {
        this.#dock.toggleAttribute("data-narrow", true);
        natural = this.#dock.getBoundingClientRect().width;
      }
      if (natural > (end ? leftRoom : rightRoom) && natural <= (end ? rightRoom : leftRoom)) end = !end;
      if (natural > Math.max(leftRoom, rightRoom)) end = leftRoom > rightRoom;
      const room = end ? leftRoom : rightRoom;
      if (natural > room) this.#dock.style.maxWidth = `${Math.max(anchor, Math.floor(room))}px`;
    } else {
      this.#dock.style.maxWidth = "";
      this.#dock.removeAttribute("data-narrow");
    }
    this.#dock.dataset.align = end ? "end" : "start";
    // The sheet opens on the side of the screen the logo is on, so it stays next to the toolbar that opened it; it
    // follows a drag across the middle.
    this.#dock.dataset.side = logoLeft + anchor / 2 < viewport.width / 2 ? "left" : "right";
    const width = this.#dock.getBoundingClientRect().width;
    const left = wide
      ? toolbarLeft(x, anchor, width, viewport.width, end)
      : leftForPosition(x, anchor, viewport.width);
    this.#dock.style.setProperty("--ib-left", `${Math.round(viewport.left + left)}px`);
    if (matched) {
      this.#panel.style.width = `${Math.round(width)}px`;
      this.#panel.style.left = "0px";
    } else {
      this.#panel.style.removeProperty("width");
      this.#panel.style.removeProperty("left");
    }
    const toolbar = this.#logo.parentElement!;
    const sheetOpen = !this.#panel.hidden && this.#panel.dataset.mode === "sheet";
    let underSheet = false;
    if (sheetOpen) {
      const sheet = this.#panel.getBoundingClientRect();
      const bounds = toolbar.getBoundingClientRect();
      underSheet = bounds.right > sheet.left && bounds.left < sheet.right;
    }
    if (this.#updateNotice.showing) {
      // A wrapped notice can use the space left by the controls and any panel above them.
      const notice = this.#updateNotice.element;
      const otherHeight = toolbar.getBoundingClientRect().height - notice.getBoundingClientRect().height;
      const panelReserve = matched || underSheet
        ? Math.ceil(this.#panel.firstElementChild!.getBoundingClientRect().height + this.#inboxControlsHeight()) + NOTICE_PANEL_BODY_PX + PANEL_GAP_PX
        : 0;
      this.#dock.style.setProperty("--ib-other-toolbar-height", `${Math.ceil(otherHeight)}px`);
      this.#dock.style.setProperty("--ib-notice-panel-reserve", `${panelReserve}px`);
      if (notice.scrollHeight > notice.clientHeight) notice.tabIndex = 0;
      else notice.removeAttribute("tabindex");
    }
    if (sheetOpen) {
      // The sheet runs the full height on its side, stopping above the toolbar where the toolbar is under it.
      const height = document.documentElement.clientHeight || window.innerHeight;
      const bottom = underSheet ? Math.round(height - toolbar.getBoundingClientRect().top + PANEL_GAP_PX) : BAR_MARGIN_PX;
      this.#panel.style.setProperty("--ib-sheet-bottom", `${bottom}px`);
    }
    if (this.#tooltipFor) this.#showTooltip(this.#tooltipFor);
    // Pins keep off the toolbar and the panel wherever they are now.
    this.#pins?.refresh();
  }

  /** The height the open inbox needs besides its header and list of threads; `0` for a panel whose whole body scrolls. */
  #inboxControlsHeight(): number {
    if (this.#state.panel !== "inbox") return 0;
    const body = this.#panel.lastElementChild!;
    const borders = this.#panel.offsetHeight - this.#panel.clientHeight;
    return borders + this.#threads.listTop - body.getBoundingClientRect().top + body.scrollTop;
  }

  /**
   * The collapsed toolbar's width (the logo with the toolbar's padding and border around it), which the stored position
   * places, and that inset: the expanded toolbar keeps the logo exactly where the collapsed one shows it.
   */
  #anchor(): { anchor: number; inset: number } {
    const toolbar = getComputedStyle(this.#logo.parentElement!);
    const inset = (Number.parseFloat(toolbar.paddingLeft) || 0) + (Number.parseFloat(toolbar.borderLeftWidth) || 0);
    return { anchor: this.#logo.getBoundingClientRect().width + 2 * inset, inset };
  }

  /** Where a drag has the collapsed toolbar's left edge (the logo's, less the inset), in viewport pixels. */
  #dragLogoLeft = 0;

  /**
   * The layout viewport, which the toolbar's CSS places it in (a fixed, top-layer box), in the coordinates element
   * rectangles use. Dragging, waking and tooltips measure against the same box, so a pinch-zoomed, panned view never
   * makes a drop land somewhere other than where it was shown.
   */
  #viewport(): { left: number; width: number } {
    return { left: 0, width: document.documentElement.clientWidth || window.innerWidth };
  }

  #startDrag(event: PointerEvent): void {
    if (event.button !== 0 || this.#drag) return;
    const logo = this.#logo.getBoundingClientRect();
    const { anchor, inset } = this.#anchor();
    this.#drag = { pointerId: event.pointerId, startX: event.clientX, startLeft: logo.left - inset, logoWidth: anchor, moved: false };
    try {
      this.#logo.setPointerCapture(event.pointerId);
    } catch {
      // Without capture the drag still follows the pointer while it stays over the logo.
    }
  }

  #moveDrag(event: PointerEvent): void {
    const drag = this.#drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.startX) <= DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      this.#hideTooltip();
      this.#dock.toggleAttribute("data-dragging", true);
    }
    const viewport = this.#viewport();
    const min = viewport.left + BAR_MARGIN_PX;
    const max = Math.max(min, viewport.left + viewport.width - BAR_MARGIN_PX - drag.logoWidth);
    this.#dragLogoLeft = Math.min(max, Math.max(min, drag.startLeft + event.clientX - drag.startX));
    const x = positionForLeft(this.#dragLogoLeft - viewport.left, drag.logoWidth, viewport.width);
    // The toolbar's direction and the panel follow the drag as it goes, so nothing jumps when it is dropped.
    this.#dock.style.setProperty("--ib-x", String(x));
    this.#dock.dataset.align = x > 2 / 3 ? "end" : "start";
    this.#layout();
    if (this.#composer.open) this.#queuePlaceComposer();
  }

  /** Ends a press on the logo; a drag (`keep`) saves where it was dropped, as a position, so it fits other widths. */
  #endDrag(event: PointerEvent, keep: boolean): void {
    const drag = this.#drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    this.#drag = null;
    if (!drag.moved) return;
    this.#dock.removeAttribute("data-dragging");
    // The release's click must not also expand or collapse the toolbar.
    this.#swallowLogoClick = true;
    setTimeout(() => {
      this.#swallowLogoClick = false;
    }, 0);
    if (keep) {
      const viewport = this.#viewport();
      const x = positionForLeft(this.#dragLogoLeft - viewport.left, drag.logoWidth, viewport.width);
      this.#saveState({ ...this.#state, x });
      this.#announce(`Toolbar moved to the ${describePosition(x)}.`);
    } else {
      this.#applyState();
    }
  }

  #tooltipTarget(node: EventTarget | null | undefined): HTMLElement | null {
    const target = node instanceof Element ? node.closest("[data-tip]") : null;
    return target instanceof HTMLElement && (this.#dock.contains(target) || this.#pins.ownsPin(target)) ? target : null;
  }

  #hasKeyboardPinTooltip(): boolean {
    const pin = this.#tooltipFor;
    return pin !== null && this.#pins.ownsPin(pin) && this.#root.activeElement === pin && pin.matches(":focus-visible");
  }

  /** Shows the tooltip of the control under the pointer (after a delay) or with keyboard focus (at once). */
  #onTipEnter(event: Event, focus: boolean): void {
    const target = this.#tooltipTarget(event.composedPath()[0]);
    if (!target || this.#drag || (!focus && this.#hasKeyboardPinTooltip())) return;
    if (target === this.#tooltipFor) return;
    if (focus && !target.matches(":focus-visible")) return;
    if (this.#tooltipTimer) clearTimeout(this.#tooltipTimer);
    // Moving from one control to the next while a tooltip shows switches it at once, as menus do.
    if (focus || this.#tooltipFor) {
      this.#showTooltip(target);
      return;
    }
    this.#tooltipTimer = setTimeout(() => this.#showTooltip(target), TOOLTIP_DELAY_MS);
  }

  #onTipLeave(event: Event): void {
    const next = (event as PointerEvent | FocusEvent).relatedTarget;
    const target = this.#tooltipTarget(event.composedPath()[0]);
    if (target && next instanceof Node && target.contains(next)) return;
    if (event.type === "pointerout" && this.#hasKeyboardPinTooltip()) return;
    if (this.#tooltipTimer) clearTimeout(this.#tooltipTimer);
    this.#tooltipTimer = null;
    // Leaving for another control keeps the tooltip until that one's own enter replaces it.
    const nextTip = this.#tooltipTarget(next);
    if (this.#tooltipFor && this.#tooltipFor === target && nextTip
      && (event.type !== "focusout" || nextTip.matches(":focus-visible"))) {
      this.#showTooltip(nextTip);
      return;
    }
    this.#hideTooltip();
  }

  #syncDeliveryClock(): void {
    const showing = this.isConnected && (!this.#threads.element.hidden || this.#tooltipFor?.dataset.role === "pin");
    if (!showing && this.#deliveryClock !== null) {
      clearInterval(this.#deliveryClock);
      this.#deliveryClock = null;
    } else if (showing && this.#deliveryClock === null) {
      this.#deliveryClock = setInterval(() => {
        const now = Date.now();
        if (!this.#threads.element.hidden) this.#threads.refreshDeliveryAges(now);
        const pin = this.#tooltipFor;
        if (pin?.dataset.role !== "pin") return;
        if (this.#pins.tooltipDetail(pin, now) !== this.#tooltip.querySelector(".tooltip-detail")?.textContent) {
          this.#showTooltip(pin);
        }
      }, 1000);
    }
  }

  #showTooltip(target: HTMLElement): void {
    if (this.#tooltipTimer) clearTimeout(this.#tooltipTimer);
    this.#tooltipTimer = null;
    const label = target.dataset.tip;
    if (!label || !target.isConnected || target.closest("[hidden], .pin-layer[data-off]")) {
      if (this.#tooltipFor === target) this.#hideTooltip();
      return;
    }
    const keys = target.dataset.tipKeys;
    const detail = target.dataset.role === "pin" ? this.#pins.tooltipDetail(target) : target.dataset.tipDetail;
    this.#tooltip.replaceChildren(h("span", { class: "tooltip-label" }, label, ...(keys ? keys.split(" ").map((key) => h("kbd", {}, key)) : [])));
    if (detail) this.#tooltip.append(h("span", { class: "tooltip-detail" }, detail));
    if (this.#tooltipFor && this.#tooltipFor !== target) this.#tooltipFor.removeAttribute("aria-describedby");
    this.#tooltipFor = target;
    this.#syncDeliveryClock();
    // Its label is the control's own; the explanation (when there is one) describes it.
    if (detail) target.setAttribute("aria-describedby", "iterbar-tooltip");
    const pinLayer = target.closest(".pin-layer");
    const container = pinLayer ?? this.#dock;
    if (this.#tooltip.parentElement !== container) container.append(this.#tooltip);
    this.#tooltip.hidden = false;
    const bounds = container.getBoundingClientRect();
    const control = target.getBoundingClientRect();
    const tipBox = this.#tooltip.getBoundingClientRect();
    const viewport = this.#viewport();
    const centre = control.left + control.width / 2;
    const left = Math.min(viewport.left + viewport.width - BAR_MARGIN_PX - tipBox.width, Math.max(viewport.left + BAR_MARGIN_PX, centre - tipBox.width / 2));
    const below = pinLayer && control.top - 8 - tipBox.height < (window.visualViewport?.offsetTop ?? 0);
    const bottom = below ? bounds.bottom - control.bottom - 8 - tipBox.height : bounds.bottom - control.top + 8;
    this.#tooltip.style.left = `${Math.round(left - bounds.left)}px`;
    this.#tooltip.style.bottom = `${Math.round(bottom)}px`;
  }

  #hideTooltip(): void {
    if (this.#tooltipTimer) clearTimeout(this.#tooltipTimer);
    this.#tooltipTimer = null;
    this.#tooltipFor?.removeAttribute("aria-describedby");
    this.#tooltipFor = null;
    this.#tooltip.hidden = true;
    this.#syncDeliveryClock();
  }

  /** The toolbar shows in full when expanded, with a panel or the composer open, or in comment mode. */
  #applyAwake(): void {
    const awake = this.#state.expanded || this.#shownPanel !== null || this.#commentMode || this.#composer.open;
    this.#dock.toggleAttribute("data-awake", awake);
    this.#layout();
  }

  /** Arrow keys (Shift for bigger steps), Home and End on the logo move the toolbar along the bottom edge. */
  #moveWithKey(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const x = positionForKey(this.#state.x, event.key, event.shiftKey);
    if (x === null) return;
    event.preventDefault();
    if (x === this.#state.x) return;
    this.#saveState({ ...this.#state, x });
    this.#announce(`Toolbar moved to the ${describePosition(x)}.`);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    [BAR_TAG]: IterbarBarElement;
  }
  interface HTMLElementEventMap {
    [COMMENT_MODE_EVENT]: CustomEvent<CommentModeEventDetail>;
  }
}

/** Registers `<iterbar-bar>` once per page; later calls (from any copy of this package) are no-ops. */
export function defineIterbarBar(): CustomElementConstructor {
  const existing = customElements.get(BAR_TAG);
  if (existing) return existing;
  customElements.define(BAR_TAG, IterbarBarElement);
  return IterbarBarElement;
}

export interface MountIterbarBarOptions {
  /** `http://127.0.0.1:<port>` of the daemon. */
  readonly daemonUrl?: string | null;
  /** The daemon's per-start token. */
  readonly token?: string | null;
  /** The project's root folder; see {@link IterbarBarElement.project}. */
  readonly project?: string | null;
  /** The bare letter that toggles comment mode; see {@link IterbarBarElement.commentShortcut}. */
  readonly commentShortcut?: string;
  /** Where to add the bar when the page has none; defaults to `document.body`. */
  readonly target?: Element;
  /** The dev server's side (the Iterbar Vite plugin passes it): versions, the CLI, and starting the daemon again. */
  readonly devServer?: DevServerLink | null;
  /** Whether comments carry the page's runtime evidence; see {@link IterbarBarElement.evidence}. */
  readonly evidence?: boolean;
}

/**
 * Defines the element and shows one bar on the page: the existing `<iterbar-bar>` when there is one (given the new
 * daemon URL and token), otherwise a new one appended to `target`.
 */
export function mountIterbarBar(options: MountIterbarBarOptions = {}): IterbarBarElement {
  // Set before defining the element, which upgrades one already in the page and restores its drafts: those of this
  // project, with their evidence only if the bar records it (so evidence comes first).
  const existing = document.querySelector(BAR_TAG);
  if (existing && options.evidence !== undefined) existing.evidence = options.evidence;
  if (existing && options.project !== undefined) {
    // The upgrade applies the attribute too, over the property.
    if (existing.hasAttribute("project")) existing.setAttribute("project", options.project ?? "");
    existing.project = options.project;
  }
  defineIterbarBar();
  const bar = existing ?? document.createElement(BAR_TAG);
  if (options.evidence !== undefined) bar.evidence = options.evidence;
  if (options.project !== undefined) bar.project = options.project;
  if (options.commentShortcut !== undefined) bar.commentShortcut = options.commentShortcut;
  bar.daemonUrl = options.daemonUrl ?? null;
  bar.token = options.token ?? null;
  if (options.devServer !== undefined) bar.devServer = options.devServer;
  if (!bar.isConnected) (options.target ?? document.body ?? document.documentElement).append(bar);
  return bar;
}
