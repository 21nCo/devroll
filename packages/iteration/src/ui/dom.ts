import type { IterationClient, IterationState } from "../client/index.js";
import { IterationRequestError } from "../client/index.js";
import type { AgentDescription, MessageContext, Recipient, TurnState } from "../protocol.js";
import { AGENT_MARKS, ICONS, type IconName } from "./icons.js";

type Child = Node | string | null | undefined | false;
type Attributes = Readonly<Record<string, string | boolean | null | undefined>>;

/** Creates an element with attributes (`true` sets an empty attribute, `false`/`null` skips it) and children. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (typeof value === "string" || value === true) element.setAttribute(name, value === true ? "" : value);
  }
  element.append(...children.filter((child): child is Node | string => child !== null && child !== undefined && child !== false));
  return element;
}

const SVG = "http://www.w3.org/2000/svg";

/** An inline Phosphor Light icon in `currentColor`, hidden from assistive technology. */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 256 256", width: "16", height: "16", "aria-hidden": "true", focusable: "false", class: "icon" })) {
    svg.setAttribute(key, value);
  }
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", ICONS[name]);
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

/** `icon(name)` at another size. */
export function smallIcon(name: IconName, size = 12): SVGSVGElement {
  const svg = icon(name);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  return svg;
}

/** Names the agent with both its side's mark and its name. */
export function agentBadge(side: Recipient, name: string, busy = false): HTMLElement {
  const mark = smallIcon(busy ? "spinner" : side === "outside" ? "terminal" : "robot");
  if (busy) mark.classList.add("spin");
  return h("span", { class: "agent-badge", "data-role": "agent-badge", "data-side": side, title: name }, mark, h("span", { class: "truncate" }, name));
}

/** What the daemon says about its agents, or nothing with a daemon that does not say. */
export type ServedAgents = readonly AgentDescription[] | null | undefined;

/** The daemon's description of an agent kind, when it gave one. */
export function agentDescription(agents: ServedAgents, kind: string | null | undefined): AgentDescription | undefined {
  return kind ? agents?.find((agent) => agent.kind === kind) : undefined;
}

/**
 * The mark of an agent kind: the one its daemon serves (checked as plain path data when it was read), else the one
 * known here, else the generic robot.
 */
export function agentIcon(kind: string | null | undefined, size = 16, agents?: ServedAgents): SVGSVGElement {
  const mark = agentDescription(agents, kind)?.mark ?? (kind && Object.hasOwn(AGENT_MARKS, kind) ? AGENT_MARKS[kind] : undefined);
  const svg = smallIcon("robot", size);
  if (!mark) return svg;
  svg.setAttribute("viewBox", mark.viewBox);
  svg.setAttribute("data-agent", kind ?? "");
  svg.querySelector("path")?.setAttribute("d", mark.path);
  return svg;
}

/** A button that shows only an icon; `label` is its accessible name and tooltip. */
export function iconButton(name: IconName, label: string, role: string): HTMLButtonElement {
  return h("button", { type: "button", class: "icon-button", "aria-label": label, title: label, "data-role": role }, icon(name));
}

export interface Popover {
  readonly open: boolean;
  show(): void;
  /** Hides the panel; `returnFocus` puts the keyboard back on the trigger. */
  hide(returnFocus?: boolean): void;
}

const MENU_ITEMS = '[role="menuitem"]:not(:disabled)';

/**
 * Makes `trigger` show and hide `panel`. The panel closes on Escape, on a press outside it and when focus leaves it.
 * A panel with `role="menu"` moves between its items with the arrow keys, Home and End.
 */
export function attachPopover(trigger: HTMLButtonElement, panel: HTMLElement, onToggle: (open: boolean) => void = () => {}): Popover {
  let open = false;
  const outside = (event: Event): void => {
    const path = event.composedPath();
    if (!path.includes(panel) && !path.includes(trigger)) popover.hide();
  };
  const popover: Popover = {
    get open() {
      return open;
    },
    show() {
      if (open) return;
      open = true;
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true);
      onToggle(true);
      (panel.querySelector<HTMLElement>(`${MENU_ITEMS}, [aria-pressed="true"]:not(:disabled)`) ?? panel.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)"))?.focus();
    },
    hide(returnFocus = false) {
      if (!open) return;
      open = false;
      panel.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", outside, true);
      onToggle(false);
      if (returnFocus) trigger.focus();
    },
  };
  panel.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  trigger.addEventListener("click", () => (open ? popover.hide() : popover.show()));
  const onKey = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === "Escape") {
      // The host page has its own Escape; this one only closes the panel.
      event.preventDefault();
      event.stopPropagation();
      popover.hide(true);
      return;
    }
    if (panel.getAttribute("role") !== "menu") return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>(MENU_ITEMS));
    const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
    if (step === undefined || items.length === 0) return;
    event.preventDefault();
    const at = items.findIndex((item) => item.matches(":focus"));
    const next = step === -Infinity ? 0 : step === Infinity ? items.length - 1 : (at + step + items.length) % items.length;
    items[next]?.focus();
  };
  trigger.addEventListener("keydown", onKey);
  panel.addEventListener("keydown", onKey);
  panel.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && next !== trigger && !panel.contains(next)) popover.hide();
  });
  return popover;
}

const sheets = new Map<string, CSSStyleSheet>();

/** Gives `root` the stylesheet `css`: a shared constructable sheet where the browser has them, a `<style>` otherwise. */
export function adoptStyles(root: ShadowRoot, css: string): void {
  try {
    let sheet = sheets.get(css);
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sheets.set(css, sheet);
    }
    root.adoptedStyleSheets = [sheet];
  } catch {
    root.append(h("style", {}, css));
  }
}

/** The names of the agents every daemon has. A daemon's own descriptions come first: see `agentName`. */
export const AGENT_NAMES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex" };

/** The name people know an agent kind by: what its daemon says, else what is known here, else the kind itself. */
export function agentName(kind: string, agents?: ServedAgents): string {
  return agentDescription(agents, kind)?.displayName ?? (Object.hasOwn(AGENT_NAMES, kind) ? AGENT_NAMES[kind] : undefined) ?? kind;
}

/** The agent kinds to show, in order: those the daemon describes, then any other a home or a choice names. */
export function agentKinds(agents: ServedAgents, others: Iterable<string> = []): string[] {
  const served = (agents ?? []).map((agent) => agent.kind);
  return [...new Set([...(served.length > 0 ? served : Object.keys(AGENT_NAMES)), ...others])];
}

/** Where a message or thread points: `path:line` when the source is known, else the selector, else the page. */
export function contextLabel(context: MessageContext | null): string | null {
  if (!context) return null;
  const source = context.target?.sourceLocation;
  if (source) return `${source.path}:${source.line}`;
  return context.target?.selector ?? context.pageUrl;
}

export function isTurnActive(turn: TurnState | undefined): boolean {
  return turn?.status === "running" || turn?.status === "awaiting-approval";
}

/** "now", "5m", "3h", "2d", then a short date. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 60 * 24 * 7) return `${Math.floor(minutes / (60 * 24))}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The text to show for a failed action: the daemon's own message when it gave one. */
export function errorMessage(error: unknown): string {
  if (error instanceof IterationRequestError) return error.message;
  return error instanceof Error && error.message ? error.message : "The request failed.";
}

// Importing this module where there is no DOM (a server render) must not throw.
const Base: typeof HTMLElement = typeof HTMLElement === "undefined" ? (class {} as unknown as typeof HTMLElement) : HTMLElement;

/** Base of the iteration elements: an open shadow root, the element's stylesheet, and a `client` whose changes call `update()`. */
export abstract class IterationElement extends Base {
  protected readonly root: ShadowRoot;
  #client: IterationClient | null = null;
  #unsubscribe: (() => void) | null = null;

  constructor(css: string) {
    super();
    this.root = this.attachShadow({ mode: "open" });
    adoptStyles(this.root, css);
  }

  get client(): IterationClient | null {
    return this.#client;
  }

  set client(client: IterationClient | null) {
    if (client === this.#client) return;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#client = client;
    if (this.isConnected) this.#listen();
    this.update();
  }

  connectedCallback(): void {
    this.#listen();
    this.update();
  }

  disconnectedCallback(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  protected get state(): IterationState | null {
    return this.#client?.getState() ?? null;
  }

  /** Dispatches a bubbling, composed event, so it crosses shadow roots. */
  protected emit(type: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  /** Brings the element's tree in line with its properties and the client's state. */
  protected abstract update(): void;

  #listen(): void {
    if (this.#client && !this.#unsubscribe) this.#unsubscribe = this.#client.subscribe(() => this.update());
  }
}
