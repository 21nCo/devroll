import type * as Catchfn from "catchfn";
import { EVIDENCE_WINDOW_AFTER_MS, EVIDENCE_WINDOW_BEFORE_MS, type EvidenceWindow } from "@iterbar/core";
import { MAX_EVIDENCE_BYTES } from "./limits.js";
import { PageErrorCapture } from "./errors.js";
import { maskEvidenceEvent, OMITTED, type MaskedEvidenceEvent } from "./mask.js";

type CollectWindow = Catchfn.CollectWindow;
type EvidenceEvent = Catchfn.EvidenceEvent;

export { MAX_EVIDENCE_BYTES };

/** Newest events each collector keeps; older ones are dropped as new ones arrive. */
export const EVIDENCE_BUFFER_SIZE = 500;

/** Version of the evidence file's own fields; each event in it is a catchfn evidence event v1. */
export const EVIDENCE_FILE_VERSION = 1;

/**
 * The `evidence` part of a feedback item: its window in epoch milliseconds, the catchfn evidence events v1 recorded in
 * it (network, WebSocket, and console and error events masked by {@link maskEvidenceEvent}), oldest first, and how
 * many of the window's events were left out: the oldest ones past {@link MAX_EVIDENCE_BYTES}, and any console call
 * with more arguments than such a file could hold placeholders for ({@link MAX_CONSOLE_ARGUMENTS}).
 */
export interface EvidenceFile {
  readonly schemaVersion: typeof EVIDENCE_FILE_VERSION;
  readonly window: { readonly start: number; readonly end: number };
  readonly omittedEvents: number;
  readonly events: readonly MaskedEvidenceEvent[];
}

/** Evidence ready to send: the draft's `evidenceWindow` and the file for the `evidence` part. */
export interface EvidenceSnapshot {
  readonly window: EvidenceWindow;
  readonly file: Blob;
}

/** One catchfn collector, as the recorder uses it. */
export interface EvidenceSource {
  start(): void;
  stop(): void;
  collect(window: CollectWindow): readonly EvidenceEvent[];
}

/** A path segment only Iterbar's own dev server endpoints use (`/__iterbar/config`, `/__iterbar/updates`). */
const OWN_PATH = "/__iterbar/";

/**
 * catchfn, or `null` when it cannot load on this page. catchfn reads page globals such as `XMLHttpRequest` when it
 * loads, and on a page where reading one throws, a static import would stop the whole bar from loading. So it is
 * imported dynamically and awaited here: the bar still finishes loading only once catchfn has (bundled with the bar,
 * that takes no request), so a bar that connects starts the collectors at once, as with a static import.
 */
const catchfn: typeof Catchfn | null = await import("catchfn").then((module) => module, () => null);

/**
 * catchfn's console, network and WebSocket collectors and Iterbar's own error capture ({@link PageErrorCapture}, which
 * reads no thrown or rejected value), or none when catchfn cannot load. The network collector keeps catchfn's
 * defaults: URLs and headers redacted (`authorization`, `cookie`, `set-cookie` and API key headers), and never a
 * request or response body. What the console and error sources record is masked before it is read
 * ({@link EvidenceRecorder.events}).
 */
function catchfnSources(): EvidenceSource[] {
  if (!catchfn) return [];
  // A capture order from catchfn's sequence, which its collectors' events share: a breadcrumb is taken and dropped.
  const crumbs = new catchfn.BreadcrumbCollector(1);
  const takeSeq = (): number | undefined => {
    crumbs.add({ type: "custom" });
    return crumbs.collect()[0]?.seq;
  };
  return [
    new catchfn.ConsoleCollector(EVIDENCE_BUFFER_SIZE),
    new PageErrorCapture(EVIDENCE_BUFFER_SIZE, takeSeq),
    new catchfn.NetworkCollector(EVIDENCE_BUFFER_SIZE),
    new catchfn.WebSocketCollector(EVIDENCE_BUFFER_SIZE),
  ];
}

/** `host` of an http, https, ws or wss URL (resolved against the page), or `null` for anything else. */
function hostOf(url: string, base: string | undefined): URL | null {
  try {
    const parsed = new URL(url, base);
    return /^(?:https?|wss?):$/.test(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

/** A page global a collector may replace, and its value before the collector started. */
interface PageSlot {
  readonly owner: object;
  readonly key: string;
  readonly value: unknown;
}

/** `owner[key]`, or `undefined` when reading it throws (an accessor a locked-down page made throw). */
function read(owner: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(owner, key) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The page globals catchfn's collectors replace: the console methods, `fetch`, `XMLHttpRequest`'s `open` and `send`,
 * and `WebSocket` with its `send`, as they are now. A global that cannot be read is left out: no collector could have
 * replaced it.
 */
function pageSlots(): PageSlot[] {
  const page = globalThis;
  const prototypeOf = (name: string): unknown => {
    const constructor = read(page, name);
    return typeof constructor === "function" ? read(constructor, "prototype") : undefined;
  };
  const owners: [unknown, readonly string[]][] = [
    [read(page, "console"), ["log", "info", "warn", "error", "debug"]],
    [page, ["fetch", "WebSocket"]],
    [prototypeOf("XMLHttpRequest"), ["open", "send"]],
    [prototypeOf("WebSocket"), ["send"]],
  ];
  const slots: PageSlot[] = [];
  for (const [owner, keys] of owners) {
    if (typeof owner !== "object" || owner === null) continue;
    for (const key of keys) {
      try {
        slots.push({ owner, key, value: Reflect.get(owner, key) as unknown });
      } catch {
        // An accessor that throws is nothing a collector could have replaced.
      }
    }
  }
  return slots;
}

/** Whether `slot` holds its saved value again, putting it back when it does not. */
function restoreSlot(slot: PageSlot): boolean {
  try {
    if (Reflect.get(slot.owner, slot.key) === slot.value) return true;
    Reflect.set(slot.owner, slot.key, slot.value);
    return Reflect.get(slot.owner, slot.key) === slot.value;
  } catch {
    return false;
  }
}

/** A page global a collector replaced: what the page had there before (`slot.value`), and what the collector put. */
interface Patch {
  readonly slot: PageSlot;
  readonly installed: unknown;
}

/** How many collectors that could not be stopped cleanly are kept for the events they recorded before. */
const MAX_RETIRED_SOURCES = 8;

/** Orders events as they happened across collectors: by time, then by catchfn's capture order. */
function byTime(a: MaskedEvidenceEvent, b: MaskedEvidenceEvent): number {
  return a.timestamp - b.timestamp || a.seq - b.seq;
}

/**
 * Records the page's runtime evidence while at least one bar uses it, and cuts the window around a comment out of it.
 * The bar's own traffic (its daemon's requests and WebSocket, and the dev server's Iterbar endpoints) is not evidence
 * about the page and is left out.
 */
export class EvidenceRecorder {
  readonly #createSources: () => EvidenceSource[];
  #sources: EvidenceSource[] | null = null;
  /**
   * Collectors whose stop threw part-way: catchfn's then still counts itself as started and would record nothing if
   * started again, so a fresh set replaces them on the next start. They are still read for what they recorded before.
   */
  #retired: EvidenceSource[] = [];
  /** What each running collector replaced when it started, put back on the last release if it is still there. */
  readonly #patches = new Map<EvidenceSource, readonly Patch[]>();
  #users = 0;
  /** Hosts (`127.0.0.1:<port>`) of the daemons the bar talks to. Kept once added: older requests stay in the buffers. */
  readonly #ownHosts = new Set<string>();
  readonly #now: () => number;
  /**
   * Globals a collector replaced that could not be put back then (the page made them read-only), with what the
   * collector left there: tried again on the last release, while that is still what they hold.
   */
  #leftovers: { readonly slot: PageSlot; readonly left: unknown }[] = [];
  /**
   * Each collected event's masked form ({@link maskEvidenceEvent}), or `null` when it is left out, or {@link OMITTED}
   * when it is left out and counted as omitted: catchfn's events are frozen and kept until their buffer drops them, so
   * each is masked once, not on every count.
   */
  readonly #masked = new WeakMap<object, MaskedEvidenceEvent | typeof OMITTED | null>();

  constructor(options: { readonly sources?: () => EvidenceSource[]; readonly now?: () => number } = {}) {
    this.#createSources = options.sources ?? catchfnSources;
    this.#now = options.now ?? Date.now;
  }

  /** Whether the collectors run. */
  get running(): boolean {
    return this.#users > 0;
  }

  /**
   * Starts the collectors for one user (a bar), unless they already run; the returned function releases that use, and
   * the last release stops them, restoring what they patched. Recorded events are kept across a stop. Neither ever
   * throws: a collector that cannot start or stop on this page records nothing, and the bar works without it.
   */
  acquire(): () => void {
    if (this.#users === 0) {
      if (this.#sources === null) {
        try {
          this.#sources = this.#createSources();
        } catch {
          this.#sources = [];
        }
      }
      for (const source of this.#sources) this.#start(source);
    }
    this.#users += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#users -= 1;
      if (this.#users === 0) this.#stopAll();
    };
  }

  /**
   * Starts one collector. One that cannot start records nothing, and the others still run. catchfn's console and
   * network collectors replace the page's functions one by one and can throw part-way (a console method or
   * `XMLHttpRequest.prototype.send` that is not writable, as on a locked-down page) with nothing set to undo the ones
   * already replaced, so the page's globals are put back as they were before it started. What a collector that started
   * replaced is remembered, so the last release can put it back even when the collector's own stop cannot.
   */
  #start(source: EvidenceSource): void {
    const before = pageSlots();
    try {
      source.start();
      this.#patches.set(source, before.flatMap((slot) => {
        const installed = read(slot.owner, slot.key);
        return installed === slot.value ? [] : [{ slot, installed }];
      }));
      return;
    } catch {
      // Undone below.
    }
    try {
      source.stop();
    } catch {
      // The globals are put back below.
    }
    for (const slot of before) {
      if (restoreSlot(slot)) continue;
      try {
        this.#leftovers.push({ slot, left: Reflect.get(slot.owner, slot.key) as unknown });
      } catch {
        // Unreadable now: nothing to compare with on release.
      }
    }
  }

  /**
   * Stops every collector (the last user left). A global that still holds what a collector put there gets the page's
   * own back, also when the collector's stop threw part-way (a global the page made read-only since); one that holds
   * something else was replaced by the page since and is left alone. A collector whose stop threw is replaced by a
   * fresh one on the next start.
   */
  #stopAll(): void {
    let broken = false;
    for (const source of this.#sources ?? []) {
      try {
        source.stop();
      } catch {
        broken = true;
      }
      for (const patch of this.#patches.get(source) ?? []) this.#undo(patch);
    }
    this.#patches.clear();
    if (broken && this.#sources) {
      this.#retired = [...this.#retired, ...this.#sources].slice(-MAX_RETIRED_SOURCES);
      this.#sources = null;
    }
    this.#leftovers = this.#leftovers.filter(({ slot, left }) => {
      try {
        // Replaced by the page since: no longer the collector's to undo.
        if (Reflect.get(slot.owner, slot.key) !== left) return false;
      } catch {
        return false;
      }
      return !restoreSlot(slot);
    });
  }

  /** Puts the page's own global back where `patch` still holds what the collector put there. */
  #undo({ slot, installed }: Patch): void {
    let current: unknown;
    try {
      current = Reflect.get(slot.owner, slot.key) as unknown;
    } catch {
      return;
    }
    if (current === installed && !restoreSlot(slot)) this.#leftovers.push({ slot, left: installed });
  }

  /** Leaves out the requests and WebSocket traffic to the daemon at `url`: they are the bar's own. */
  ignoreDaemon(url: string): void {
    const parsed = hostOf(url, undefined);
    if (parsed) this.#ownHosts.add(parsed.host);
  }

  /**
   * The page's events whose time lies in `[since, until]`, oldest first, as the evidence may hold them: every event a
   * collector reports passes {@link maskEvidenceEvent} here, before it is counted, shown or attached, so a console or
   * error event leaves the recorder with its page-written values masked, and any other kind not at all.
   */
  events(since: number, until: number): MaskedEvidenceEvent[] {
    return this.#collect(since, until).events;
  }

  /**
   * {@link events}, with how many of the window's events the evidence can never hold ({@link OMITTED}): they are left
   * out whole and counted in the file's `omittedEvents`.
   */
  #collect(since: number, until: number): { events: MaskedEvidenceEvent[]; omitted: number } {
    const base = typeof location === "undefined" ? undefined : location.href;
    const events: MaskedEvidenceEvent[] = [];
    let omitted = 0;
    for (const source of [...this.#retired, ...(this.#sources ?? [])]) {
      let collected: readonly EvidenceEvent[];
      try {
        collected = source.collect({ since, until });
      } catch {
        continue;
      }
      for (const event of collected) {
        const safe = this.#mask(event);
        if (safe === OMITTED) omitted += 1;
        else if (safe && !this.#isOwn(safe, base)) events.push(safe);
      }
    }
    events.sort(byTime);
    return { events, omitted };
  }

  /** How many of the page's events lie in the window that ends now and starts {@link EVIDENCE_WINDOW_BEFORE_MS} ago. */
  recentCount(): number {
    const now = this.#now();
    return this.events(now - EVIDENCE_WINDOW_BEFORE_MS, now).length;
  }

  /**
   * The evidence of a comment made at `anchor`: the events from {@link EVIDENCE_WINDOW_BEFORE_MS} before it to
   * {@link EVIDENCE_WINDOW_AFTER_MS} after it.
   */
  snapshot(anchor: number): EvidenceSnapshot {
    const start = anchor - EVIDENCE_WINDOW_BEFORE_MS;
    const end = anchor + EVIDENCE_WINDOW_AFTER_MS;
    const { events, omitted } = this.#collect(start, end);
    const { text, eventCount } = encodeEvidence(events, { start, end }, MAX_EVIDENCE_BYTES, omitted);
    return {
      window: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), eventCount },
      file: new Blob([text], { type: "application/json" }),
    };
  }

  #mask(event: EvidenceEvent): MaskedEvidenceEvent | typeof OMITTED | null {
    if (typeof event !== "object" || event === null) return null;
    let safe = this.#masked.get(event);
    if (safe === undefined) {
      safe = maskEvidenceEvent(event);
      this.#masked.set(event, safe);
    }
    return safe;
  }

  #isOwn(event: MaskedEvidenceEvent, base: string | undefined): boolean {
    if (event.kind !== "network" && event.kind !== "websocket") return false;
    const url = hostOf(event.url, base);
    if (!url) return false;
    if (this.#ownHosts.has(url.host)) return true;
    // The dev server's Iterbar endpoints, which the bar's settings call on the page's own origin.
    return base !== undefined && url.origin === new URL(base).origin && url.pathname.includes(OWN_PATH);
  }
}

const encoder = new TextEncoder();

/**
 * Serializes `events` as an {@link EvidenceFile} of at most `maxBytes` UTF-8 bytes, leaving out the oldest events
 * when they do not all fit. `omitted` more of the window's events were already left out whole (see {@link OMITTED}),
 * and are counted with them.
 */
export function encodeEvidence(
  events: readonly MaskedEvidenceEvent[], window: EvidenceFile["window"], maxBytes = MAX_EVIDENCE_BYTES, omitted = 0,
): { text: string; eventCount: number } {
  const sizes = events.map((event) => encoder.encode(JSON.stringify(event)).byteLength + 1);
  const empty = (omittedEvents: number): string =>
    JSON.stringify({ schemaVersion: EVIDENCE_FILE_VERSION, window, omittedEvents, events: [] } satisfies EvidenceFile);
  // The envelope as it would be with every event omitted, so its count never grows past what was reserved.
  let total = encoder.encode(empty(omitted + events.length)).byteLength + sizes.reduce((sum, size) => sum + size, 0);
  let first = 0;
  while (first < events.length && total > maxBytes) {
    total -= sizes[first]!;
    first += 1;
  }
  const kept = events.slice(first);
  const file: EvidenceFile = { schemaVersion: EVIDENCE_FILE_VERSION, window, omittedEvents: omitted + first, events: kept };
  return { text: JSON.stringify(file), eventCount: kept.length };
}

let shared: EvidenceRecorder | null = null;

/** The page's one recorder, shared by every bar in it. */
export function pageEvidence(): EvidenceRecorder {
  shared ??= new EvidenceRecorder();
  return shared;
}
