import type { Feedback } from "@iterbar/core";
import { agentProgress, STATUS_LABELS } from "./agent-progress.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";

/** The attribute that marks a slot's rendered variant with the slot's name (see @iterbar/variants slotRootAttributes). */
const SLOT_ATTRIBUTE = "data-iterbar-slot";

/** Statuses whose threads still show a pin on the page: everything the agent or the user has not closed. */
const PINNED_STATUSES: ReadonlySet<Feedback["status"]> = new Set(["open", "working", "needs-info"]);

/** Size of a pin, in CSS pixels; it sits on its element's top-right corner, inset by half of it. */
const PIN_SIZE_PX = 22;

/** Waits this long after page changes (DOM mutations) before finding the pinned elements again. */
const RESOLVE_DELAY_MS = 150;

export interface PinLayerOptions {
  /** The pins are appended here, inside the bar's shadow root. */
  readonly container: ParentNode;
  /** The bar's host element: mutations inside the bar never make the layer look for elements again. */
  readonly host: Element;
  /** A pin was clicked: the newest of its threads (and every thread on that element). */
  readonly onOpen: (ids: readonly string[]) => void;
  /** A draft's pin was clicked: the newest draft on that element (and every draft on it). */
  readonly onOpenDraft: (ids: readonly string[]) => void;
  /** A restored draft's element was found, or is no longer (see {@link PinLayer.draftElement}). */
  readonly onDraftElements: () => void;
  /** The page changed, or the variants it shows: an element {@link PinLayer.findRecorded} looks for may have come or gone. */
  readonly onResolve: () => void;
  /** A pin moved, changed or disappeared, so its open tooltip may need to follow it. */
  readonly onPlace?: () => void;
  /** The page URL threads are filed under, as slot reports file it; `null` for a page the contract cannot name. */
  readonly pageUrl: () => string | null;
  /** Areas the bar draws (the toolbar, an open panel): a pin that would overlap one hides. */
  readonly avoid?: () => readonly DOMRect[];
}

/** What a comment recorded about its element when it was picked. */
export type RecordedPick = Pick<Feedback, "target" | "pageUrl" | "activeVariants">;

/** A draft not sent yet, on the element it was picked on. */
export interface DraftPin extends RecordedPick {
  readonly id: string;
  /** The picked element; `null` for a draft restored after a reload, whose element is found as a thread's is. */
  readonly element: Element | null;
}

interface Pin {
  readonly kind: "thread" | "draft";
  readonly element: Element;
  readonly ids: string[];
  readonly button: HTMLButtonElement;
  readonly count: HTMLSpanElement;
}

interface PinGroup {
  readonly ids: string[];
  /** Threads in newest-first order, matching the ids and the inbox. */
  readonly threads?: Feedback[];
}

/** Whether an element with `style` is the containing block of fixed elements inside it, as a transform makes it. */
function holdsFixed(style: CSSStyleDeclaration): boolean {
  const individual = (value: string | undefined) => value !== undefined && value !== "" && value !== "none";
  return style.transform !== "none" || individual(style.translate) || individual(style.rotate) || individual(style.scale)
    || style.perspective !== "none" || style.filter !== "none"
    || (style.backdropFilter !== undefined && style.backdropFilter !== "none" && style.backdropFilter !== "")
    || /paint|layout|strict|content/.test(style.contain)
    || /transform|translate|rotate|scale|perspective|filter/.test(style.willChange);
}

/**
 * The part of `element` its scrolling or clipping ancestors leave in view, as a viewport rectangle; `null` when none
 * of it is (scrolled out of an `overflow: auto` list, say).
 */
function visibleRect(element: Element): DOMRect | null {
  const rect = element.getBoundingClientRect();
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;
  // A box clips only the elements whose containing block is that box or inside it. A fixed element's containing block
  // is the viewport or the nearest ancestor that holds fixed elements (a transform, filter, perspective, containment);
  // an absolute one's is the nearest positioned ancestor (or one that holds fixed elements). Boxes between an element
  // and its containing block do not clip it, so they are skipped; the same rule applies again past each fixed or
  // absolute ancestor.
  let escaping = getComputedStyle(element).position;
  // The body's overflow moves to the viewport when the root's is visible: then the body itself clips nothing.
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyPropagates = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible";
  for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    // An element that generates no box (display: contents) clips nothing and is no containing block.
    if (style.display === "contents") continue;
    if (escaping === "fixed" && !holdsFixed(style)) continue;
    if (escaping === "absolute" && style.position === "static" && !holdsFixed(style)) continue;
    escaping = style.position === "fixed" || style.position === "absolute" ? style.position : "static";
    if (ancestor === document.body && bodyPropagates) continue;
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (!clipsX && !clipsY) continue;
    // Each axis is clipped only where the ancestor clips it.
    const box = ancestor.getBoundingClientRect();
    if (clipsX) {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
    if (clipsY) {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    if (right <= left || bottom <= top) return null;
  }
  if (right <= left || bottom <= top) return null;
  return new DOMRect(left, top, right - left, bottom - top);
}

/**
 * Comment pins: a small comment icon on the page element each unfinished thread on this page is about (open, in
 * progress or needing info), like the pins of a design tool. Clicking one opens its thread in the inbox. A pin goes
 * once its thread is done or archived, hides while its element is gone, hidden or scrolled out of view, and follows
 * it as the page scrolls, resizes or changes. Threads are found by the selector the bar recorded when the comment was
 * picked; an element the selector no longer finds (the page changed shape) gets no pin. Drafts not sent yet get pins
 * of their own, neutral and dashed, on the elements they were picked on; clicking one opens the draft.
 *
 * The layer is a manual popover in the top layer, like the bar, so page stacking cannot hide it; only the pins take
 * pointer events.
 */
export class PinLayer {
  readonly #options: PinLayerOptions;
  readonly #layer = h("div", { class: "pin-layer", popover: "manual", "data-role": "pin-layer" });
  /** One pin per element: threads whose recorded selectors find the same element share it. */
  readonly #pins = new Map<Element, Pin>();
  /** Draft pins, one per element, in their own style; they show whatever the connection, as drafts stay in the browser. */
  readonly #draftPins = new Map<Element, Pin>();
  #drafts: readonly DraftPin[] = [];
  /** The element each draft is on, by draft id; none for a restored draft whose element is not on the page. */
  #draftElements = new Map<string, Element>();
  #threads: readonly Feedback[] = [];
  #active = new Map<string, string>();
  #enabled = true;
  #supportsDelivery = false;
  readonly #pinThreads = new WeakMap<HTMLElement, readonly Feedback[]>();
  #attached = false;
  #frame: number | null = null;
  #resolveTimer: ReturnType<typeof setTimeout> | null = null;
  #mutations: MutationObserver | null = null;
  #resizes: ResizeObserver | null = null;

  constructor(options: PinLayerOptions) {
    this.#options = options;
    options.container.append(this.#layer);
  }

  /** The pins shown now, for tests and the bar's own checks. */
  get size(): number {
    return [...this.#pins.values()].filter((pin) => !pin.button.hidden).length;
  }

  /** Whether pins show at all (the bar hides them while it has no daemon). */
  set enabled(value: boolean) {
    if (value === this.#enabled) return;
    this.#enabled = value;
    this.#rebuild();
  }

  /** Whether any pin shows (the settings can turn pins off); the layer keeps following its elements either way. */
  set visible(value: boolean) {
    this.#layer.toggleAttribute("data-off", !value);
  }

  /** The colours the settings choose (`auto` follows the system). */
  set theme(value: string) {
    this.#layer.dataset.theme = value;
  }

  /** Cancels the inverse page zoom the bar applies, so the pins line up with viewport rectangles. */
  setZoom(zoom: string): void {
    this.#layer.style.zoom = zoom;
  }

  attach(): void {
    if (this.#attached) return;
    this.#attached = true;
    try {
      this.#layer.showPopover?.();
    } catch {
      // Left as an ordinary fixed layer.
    }
    window.addEventListener("scroll", this.#queuePlace, { capture: true, passive: true });
    window.addEventListener("resize", this.#queuePlace, { passive: true });
    // An image or font that finishes loading can move an element without changing it or its size.
    window.addEventListener("load", this.#queuePlace, { capture: true, passive: true });
    void document.fonts?.ready.then(() => this.#queuePlace());
    if (typeof MutationObserver === "function") {
      this.#mutations = new MutationObserver((records) => {
        if (records.every((record) => this.#options.host.contains(record.target))) return;
        this.#queueResolve();
      });
      // Every attribute: a recorded selector may name any of them (an id, a class, data-testid, data-iterbar-src).
      this.#mutations.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    }
    if (typeof ResizeObserver === "function") this.#resizes = new ResizeObserver(this.#queuePlace);
    this.#rebuild();
  }

  detach(): void {
    if (!this.#attached) return;
    this.#attached = false;
    // The pins go with the observers; attaching again builds them afresh, each observed by the new resize observer.
    for (const pin of [...this.#pins.values(), ...this.#draftPins.values()]) pin.button.remove();
    this.#pins.clear();
    this.#draftPins.clear();
    window.removeEventListener("scroll", this.#queuePlace, true);
    window.removeEventListener("resize", this.#queuePlace);
    window.removeEventListener("load", this.#queuePlace, true);
    this.#mutations?.disconnect();
    this.#mutations = null;
    this.#resizes?.disconnect();
    this.#resizes = null;
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    if (this.#resolveTimer) clearTimeout(this.#resolveTimer);
    this.#resolveTimer = null;
    try {
      this.#layer.hidePopover?.();
    } catch {
      // Not shown.
    }
  }

  /**
   * The variant each slot on the page shows. A thread made on an element inside a slot gets its pin only while that
   * slot shows the variant the thread recorded, since two variants can share a selector.
   */
  setActiveVariants(active: readonly { readonly slot: string; readonly variant: string }[]): void {
    const next = new Map(active.map((each) => [each.slot, each.variant]));
    if (next.size === this.#active.size && [...next].every(([slot, variant]) => this.#active.get(slot) === variant)) return;
    this.#active = next;
    this.#rebuild();
  }

  /**
   * Whether `element` shows what `thread` was made on: outside any slot, or in the recorded variant of every slot
   * around it (a slot nested in another one's variant needs the outer variant to match too).
   */
  #onRecordedVariant(thread: RecordedPick, element: Element): boolean {
    for (let at = element.closest(`[${SLOT_ATTRIBUTE}]`); at; at = at.parentElement?.closest(`[${SLOT_ATTRIBUTE}]`) ?? null) {
      const slot = at.getAttribute(SLOT_ATTRIBUTE)!;
      const recorded = thread.activeVariants?.find((each) => each.slot === slot)?.variant;
      const shown = this.#active.get(slot);
      if (recorded !== undefined && shown !== undefined && recorded !== shown) return false;
    }
    return true;
  }

  /** The threads the bar holds; the unfinished ones on this page get pins. */
  update(threads: readonly Feedback[], supportsDelivery: boolean): void {
    this.#threads = threads;
    this.#supportsDelivery = supportsDelivery;
    this.#rebuild();
  }

  /** The drafts in the tray: each gets a pin on its element, in the draft style, newest first per element. */
  updateDrafts(drafts: readonly DraftPin[]): void {
    this.#drafts = drafts;
    this.#rebuild();
  }

  /** The element the draft `id` is on, or `null` when it was restored and its element is not on this page. */
  draftElement(id: string): Element | null {
    return this.#draftElements.get(id) ?? null;
  }

  /** The draft pins shown now, for tests. */
  get draftSize(): number {
    return [...this.#draftPins.values()].filter((pin) => !pin.button.hidden).length;
  }

  /**
   * Builds the pins from the threads: finds each unfinished thread's element (again, as the page may have replaced or
   * removed it) and gives every element found one pin with its threads, newest first. Then places them.
   */
  #rebuild(): void {
    const page = this.#options.pageUrl();
    const groups = new Map<Element, PinGroup>();
    if (this.#enabled && this.#attached && page !== null) {
      const found = new Map<string, Element | null>();
      for (const thread of this.#threads) {
        if (!PINNED_STATUSES.has(thread.status) || thread.pageUrl !== page || !thread.target) continue;
        const { selector } = thread.target;
        if (!found.has(selector)) found.set(selector, this.#find(selector));
        const element = found.get(selector);
        if (!element || !this.#onRecordedVariant(thread, element)) continue;
        const group = groups.get(element);
        if (group?.threads) {
          group.ids.push(thread.id);
          group.threads.push(thread);
        } else {
          groups.set(element, { ids: [thread.id], threads: [thread] });
        }
      }
    }
    const drafts = new Map<Element, PinGroup>();
    const before = this.#draftElements;
    this.#draftElements = new Map();
    // Newest first, like a thread pin's ids.
    for (const draft of [...this.#drafts].reverse()) {
      const { id } = draft;
      const element = draft.element ?? this.#findRecorded(draft, page);
      if (!element) continue;
      this.#draftElements.set(id, element);
      if (!this.#attached || !element.isConnected || this.#options.host.contains(element)) continue;
      const group = drafts.get(element);
      if (group) group.ids.push(id);
      else drafts.set(element, { ids: [id] });
    }
    this.#sync(this.#pins, groups, "thread");
    this.#sync(this.#draftPins, drafts, "draft");
    this.#place();
    if (this.#drafts.some(({ id }) => before.has(id) !== this.#draftElements.has(id))) this.#options.onDraftElements();
    this.#options.onResolve();
  }

  ownsPin(element: HTMLElement): boolean {
    return element.parentElement === this.#layer && element.dataset.role === "pin";
  }

  /** Reads the detail at display time, so hovering a pin long after an event shows the current age. */
  tooltipDetail(button: HTMLElement, now = Date.now()): string | undefined {
    const threads = this.#pinThreads.get(button);
    if (!threads) return undefined;
    if (threads.length === 1) return agentProgress(threads[0]!, this.#supportsDelivery, now)?.detail;
    const details = threads.slice(0, 3).map((thread, index) => {
      const progress = agentProgress(thread, this.#supportsDelivery, now);
      const label = progress?.label ?? STATUS_LABELS[thread.status];
      return `Comment ${index + 1}: ${label}.${progress ? ` ${progress.detail}` : ""}`;
    });
    const remaining = threads.length - details.length;
    if (remaining > 0) details.push(`${remaining} more in the inbox.`);
    return details.join(" · ");
  }

  /** The element `pick` was recorded on, or `null` when it is not on this page. */
  findRecorded(pick: RecordedPick): Element | null {
    return this.#findRecorded(pick, this.#options.pageUrl());
  }

  /** The element a pick was recorded on, when `page` is its page and shows the variant it was made on. */
  #findRecorded(pick: RecordedPick, page: string | null): Element | null {
    if (!pick.target || pick.pageUrl !== page) return null;
    const element = this.#find(pick.target.selector);
    return element && this.#onRecordedVariant(pick, element) ? element : null;
  }

  /** Makes `pins` match `groups`: one pin per element with its ids, created, updated or removed as needed. */
  #sync(pins: Map<Element, Pin>, groups: ReadonlyMap<Element, PinGroup>, kind: Pin["kind"]): void {
    for (const [element, pin] of pins) {
      if (groups.has(element)) continue;
      pin.button.remove();
      pins.delete(element);
      if (!this.#pins.has(element) && !this.#draftPins.has(element)) this.#resizes?.unobserve(element);
    }
    for (const [element, { ids, threads }] of groups) {
      let pin = pins.get(element);
      if (!pin) {
        const count = h("span", { class: "pin-count", hidden: true });
        const button = kind === "thread"
          ? h("button", { type: "button", class: "pin", "data-role": "pin" }, icon("comment"), count)
          : h("button", { type: "button", class: "pin draft-pin", "data-role": "draft-pin" }, icon("drafts"), count);
        const created: Pin = { kind, element, ids: [], button, count };
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          if (kind === "thread") this.#options.onOpen([...created.ids]);
          else this.#options.onOpenDraft([...created.ids]);
        });
        this.#layer.append(button);
        pins.set(element, created);
        this.#resizes?.observe(element);
        pin = created;
      }
      pin.ids.splice(0, pin.ids.length, ...ids);
      pin.count.textContent = String(ids.length);
      pin.count.hidden = ids.length < 2;
      const noun = kind === "thread" ? "comment" : "draft";
      const action = ids.length === 1 ? `Open ${noun}` : `Open ${ids.length} ${noun}s`;
      const progress = threads?.map((thread) => agentProgress(thread, this.#supportsDelivery));
      // The pin's icon represents the newest thread. Its accessible label lists all states.
      const newest = progress?.[0];
      if (pin.button.dataset.progress !== newest?.kind) pin.button.firstChild?.replaceWith(icon(newest?.glyph ?? "comment"));
      if (newest) pin.button.dataset.progress = newest.kind;
      else delete pin.button.dataset.progress;

      if (threads && progress?.some(Boolean)) {
        const labels = threads.map((thread, index) => progress[index]?.label ?? STATUS_LABELS[thread.status]);
        this.#pinThreads.set(pin.button, threads);
        pin.button.setAttribute("aria-label", `${action}: ${labels.join(", ")}`);
        pin.button.dataset.tip = ids.length === 1 ? labels[0]! : `${ids.length} comments`;
        pin.button.removeAttribute("title");
      } else {
        this.#pinThreads.delete(pin.button);
        pin.button.setAttribute("aria-label", action);
        delete pin.button.dataset.tip;
        pin.button.title = ids.length === 1 ? (kind === "thread" ? "Open comment" : "Open draft (not sent yet)") : `${ids.length} ${noun}s`;
      }
      pin.button.dataset[kind === "thread" ? "feedbackIds" : "draftIds"] = ids.join(" ");
    }
  }

  /** The element a recorded selector finds now; never one inside the bar, and none for a selector that throws. */
  #find(selector: string): Element | null {
    let element: Element | null;
    try {
      element = document.querySelector(selector);
    } catch {
      element = null;
    }
    return element && !this.#options.host.contains(element) ? element : null;
  }

  readonly #queueResolve = (): void => {
    if (this.#resolveTimer) return;
    this.#resolveTimer = setTimeout(() => {
      this.#resolveTimer = null;
      this.#rebuild();
    }, RESOLVE_DELAY_MS);
  };

  readonly #queuePlace = (): void => {
    if (this.#frame !== null) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = null;
      this.#place();
    });
  };

  /** Places the pins again, as when the bar's toolbar or panel moved. */
  refresh(): void {
    this.#queuePlace();
  }

  /**
   * Puts each pin on its element's top-right corner; one whose element is gone, hidden or out of view hides, and so
   * does one that would sit on the bar's toolbar or open panel.
   */
  #place(): void {
    const width = document.documentElement.clientWidth || window.innerWidth;
    const height = document.documentElement.clientHeight || window.innerHeight;
    let avoid: readonly DOMRect[] = [];
    try {
      avoid = this.#options.avoid?.() ?? [];
    } catch {
      // Pins still show; only the areas to keep clear are unknown.
    }
    for (const pin of [...this.#pins.values(), ...this.#draftPins.values()]) {
      const element = pin.element;
      const rect = element.isConnected ? visibleRect(element) : null;
      const shown = rect !== null && rect.width > 0 && rect.height > 0
        && rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width
        && (element as HTMLElement).checkVisibility?.({ visibilityProperty: true, opacityProperty: false }) !== false;
      if (!shown || !rect) {
        pin.button.hidden = true;
        continue;
      }
      // A draft pin on an element that also has a thread pin sits just left of it, or just right of it when the left
      // has no room (the element is at the viewport's left edge).
      const corner = Math.min(width - PIN_SIZE_PX - 2, Math.max(2, rect.right - PIN_SIZE_PX / 2));
      let left = corner;
      if (pin.kind === "draft" && this.#pins.has(element)) {
        left = corner - PIN_SIZE_PX - 4 >= 2 ? corner - PIN_SIZE_PX - 4 : corner + PIN_SIZE_PX + 4;
      }
      const top = Math.min(height - PIN_SIZE_PX - 2, Math.max(2, rect.top - PIN_SIZE_PX / 2));
      const covered = avoid.some((area) => left < area.right && left + PIN_SIZE_PX > area.left
        && top < area.bottom && top + PIN_SIZE_PX > area.top);
      pin.button.hidden = covered;
      if (covered) continue;
      pin.button.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    }
    this.#options.onPlace?.();
  }
}
