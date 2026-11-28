import {
  ConsoleCollector,
  ErrorCollector,
  NetworkCollector,
  WebSocketCollector,
  type CollectWindow,
  type EvidenceEvent,
} from "catchfn";
import { EVIDENCE_WINDOW_AFTER_MS, EVIDENCE_WINDOW_BEFORE_MS, type EvidenceWindow } from "@iterbar/core";

/** Newest events each collector keeps; older ones are dropped as new ones arrive. */
export const EVIDENCE_BUFFER_SIZE = 500;

/**
 * Largest evidence file the bar sends, in bytes: the oldest events of the window are left out past it. Well under the
 * daemon's attachment limit, so a page that logs a lot still gets its comment stored.
 */
export const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;

/** Version of the evidence file's own fields; each event in it is a catchfn evidence event v1. */
export const EVIDENCE_FILE_VERSION = 1;

/**
 * The `evidence` part of a feedback item: its window in epoch milliseconds, the catchfn evidence events v1 recorded in
 * it (console, network, error and WebSocket), oldest first, and how many of the window's oldest events were left out
 * to keep the file within {@link MAX_EVIDENCE_BYTES}.
 */
export interface EvidenceFile {
  readonly schemaVersion: typeof EVIDENCE_FILE_VERSION;
  readonly window: { readonly start: number; readonly end: number };
  readonly omittedEvents: number;
  readonly events: readonly EvidenceEvent[];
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
 * catchfn's console, network, error and WebSocket collectors. The network collector keeps catchfn's defaults: URLs and
 * headers redacted (`authorization`, `cookie`, `set-cookie` and API key headers), and never a request or response body.
 */
function catchfnSources(): EvidenceSource[] {
  return [
    new ConsoleCollector(EVIDENCE_BUFFER_SIZE),
    new NetworkCollector(EVIDENCE_BUFFER_SIZE),
    new ErrorCollector(EVIDENCE_BUFFER_SIZE),
    new WebSocketCollector(EVIDENCE_BUFFER_SIZE),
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

/** Orders events as they happened across collectors: by time, then by catchfn's capture order. */
function byTime(a: EvidenceEvent, b: EvidenceEvent): number {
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
  #users = 0;
  /** Hosts (`127.0.0.1:<port>`) of the daemons the bar talks to. Kept once added: older requests stay in the buffers. */
  readonly #ownHosts = new Set<string>();
  readonly #now: () => number;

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
   * the last release stops them, restoring what they patched. Recorded events are kept across a stop.
   */
  acquire(): () => void {
    this.#sources ??= this.#createSources();
    if (this.#users === 0) {
      for (const source of this.#sources) {
        try {
          source.start();
        } catch {
          // A collector that cannot start records nothing; the others still run.
        }
      }
    }
    this.#users += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#users -= 1;
      if (this.#users > 0) return;
      for (const source of this.#sources ?? []) {
        try {
          source.stop();
        } catch {
          // Already restored as far as it can be.
        }
      }
    };
  }

  /** Leaves out the requests and WebSocket traffic to the daemon at `url`: they are the bar's own. */
  ignoreDaemon(url: string): void {
    const parsed = hostOf(url, undefined);
    if (parsed) this.#ownHosts.add(parsed.host);
  }

  /** The page's events whose time lies in `[since, until]`, oldest first. */
  events(since: number, until: number): EvidenceEvent[] {
    const base = typeof location === "undefined" ? undefined : location.href;
    const events: EvidenceEvent[] = [];
    for (const source of this.#sources ?? []) {
      let collected: readonly EvidenceEvent[];
      try {
        collected = source.collect({ since, until });
      } catch {
        continue;
      }
      for (const event of collected) {
        if (!this.#isOwn(event, base)) events.push(event);
      }
    }
    return events.sort(byTime);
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
    const { text, eventCount } = encodeEvidence(this.events(start, end), { start, end });
    return {
      window: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), eventCount },
      file: new Blob([text], { type: "application/json" }),
    };
  }

  #isOwn(event: EvidenceEvent, base: string | undefined): boolean {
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
 * when they do not all fit.
 */
export function encodeEvidence(
  events: readonly EvidenceEvent[], window: EvidenceFile["window"], maxBytes = MAX_EVIDENCE_BYTES,
): { text: string; eventCount: number } {
  const sizes = events.map((event) => encoder.encode(JSON.stringify(event)).byteLength + 1);
  const empty = (omittedEvents: number): string =>
    JSON.stringify({ schemaVersion: EVIDENCE_FILE_VERSION, window, omittedEvents, events: [] } satisfies EvidenceFile);
  // The envelope as it would be with every event omitted, so its count never grows past what was reserved.
  let total = encoder.encode(empty(events.length)).byteLength + sizes.reduce((sum, size) => sum + size, 0);
  let first = 0;
  while (first < events.length && total > maxBytes) {
    total -= sizes[first]!;
    first += 1;
  }
  const kept = events.slice(first);
  const file: EvidenceFile = { schemaVersion: EVIDENCE_FILE_VERSION, window, omittedEvents: first, events: kept };
  return { text: JSON.stringify(file), eventCount: kept.length };
}

let shared: EvidenceRecorder | null = null;

/** The page's one recorder, shared by every bar in it. */
export function pageEvidence(): EvidenceRecorder {
  shared ??= new EvidenceRecorder();
  return shared;
}
