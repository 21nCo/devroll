import type { BuiltExport, ExportRequest } from "./export.js";

// The two files of one Export sheet are two requests. The first builds the export and the second is served from it, so
// both carry the same time stamp and the same decisions. Finished exports stay in memory only, a few and not for long.

const MAX_PAIRS = 4;
const MAX_AGE_MS = 10 * 60_000;

interface RunningPair<T> {
  built: Promise<T>;
  stop: AbortController;
  consumers: number;
}

interface FinishedPair<T> {
  built: Promise<T>;
  /** When the build was done. The age of the pair counts from here. */
  at: number;
  /** Frees the memory when nobody asks again. */
  timer: NodeJS.Timeout;
}

/** Keeps an export, or a part of one that takes long to make, for the requests of one Export sheet. */
export class DownloadPairs<T = BuiltExport> {
  /** A running build stays for its pair, so that the other request never starts a second one. */
  readonly #building = new Map<string, RunningPair<T>>();
  /** The oldest first. Only these count toward the limit. */
  readonly #finished = new Map<string, FinishedPair<T>>();
  /** How many pages are being made from each pair (`use`). Such a pair is not let go. */
  readonly #used = new Map<string, number>();

  constructor(private readonly options: { replaceAbandoned?: boolean } = {}) {}

  /** The export this pair ID already has for this review, revision and report, or the one `build` makes. */
  get(pairId: string, { reviewId, revision, reportId }: ExportRequest & { revision: number }, now: () => Date,
    build: (signal: AbortSignal) => Promise<T>, keep: (result: T) => boolean = () => true, retryIncomplete = false,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = keyOf(pairId, { reviewId, revision, reportId });
    const running = this.#building.get(key);
    if (running) {
      const again = (retry: boolean) =>
        this.get(pairId, { reviewId, revision, reportId }, now, build, keep, retry, signal);
      if (!running.stop.signal.aborted) {
        const built = this.#join(running, signal);
        return retryIncomplete ? built.then((result) => keep(result) ? result : again(false)) : built;
      }
      // Let an abandoned read close before replacing it unless the build only joins another cache's read.
      if (!this.options.replaceAbandoned) {
        return running.built.then(() => again(retryIncomplete), () => again(retryIncomplete));
      }
    }
    const kept = this.#finished.get(key);
    if (kept) {
      // Timers stand still while the computer sleeps, so the age decides. A clock set back also ends the pair.
      // While a page is made from the pair, every request gets that same one.
      if (this.#used.has(key) || isFresh(now().getTime() - kept.at)) return kept.built;
      this.#drop(key);
    }
    const stop = new AbortController();
    const built = build(stop.signal);
    const started = { built, stop, consumers: 0 };
    this.#building.set(key, started);
    // Neither a failed build nor a failure while it is put away may keep the pair or go unhandled.
    const forget = () => {
      if (this.#building.get(key) === started) this.#building.delete(key);
    };
    void built.then((result) => {
      if (this.#building.get(key) !== started) return;
      if (keep(result)) this.#finish(key, built, now().getTime());
      else forget();
    }, forget).catch(forget);
    return this.#join(started, signal);
  }

  /** Keeps an active build alive while its consumer prepares to use the result. */
  retainRunning(pairId: string, request: ExportRequest & { revision: number }, signal: AbortSignal): void {
    const running = this.#building.get(keyOf(pairId, request));
    if (running && !running.stop.signal.aborted && !signal.aborted) {
      // The caller reads the result through get once it is ready to use it.
      void this.#join(running, signal).catch(() => undefined);
    }
  }

  #join(running: RunningPair<T>, signal?: AbortSignal): Promise<T> {
    running.consumers += 1;
    if (!signal) return running.built;
    const release = () => {
      running.consumers -= 1;
      if (running.consumers === 0) running.stop.abort(signal.reason);
    };
    if (signal.aborted) release();
    else signal.addEventListener("abort", release, { once: true });
    return running.built.finally(() => signal.removeEventListener("abort", release));
  }

  /**
   * Renders the page of the pair's export, which reads the screenshots. The pair stays until the page is done, however
   * long that takes and however many other pairs finish meanwhile. Then it is the newest, for what is left of its time.
   */
  async use<R>(pairId: string, request: ExportRequest & { revision: number }, now: () => Date, build: () => Promise<T>,
    render: (result: T) => Promise<R>,
  ): Promise<R> {
    const key = keyOf(pairId, request);
    // Asked for before it counts as in use, so that a pair past its time is not kept for a new page.
    const built = this.get(pairId, request, now, build);
    this.#used.set(key, (this.#used.get(key) ?? 0) + 1);
    try {
      return await render(await built);
    } finally {
      const left = this.#used.get(key)! - 1;
      if (left > 0) this.#used.set(key, left);
      else this.#used.delete(key);
      const kept = this.#finished.get(key);
      if (kept) this.#finish(key, kept.built, kept.at, now().getTime() - kept.at);
    }
  }

  /** Moves the pair to the finished ones, as the newest, and lets the oldest that is not in use go when there are too many. */
  #finish(key: string, built: Promise<T>, at: number, age = 0): void {
    this.#building.delete(key);
    this.#drop(key);
    if (isFresh(age) || this.#used.has(key)) {
      // A pair in use outlives its timer. The end of its page sets a new one, or lets the pair go.
      const timer = setTimeout(() => { if (!this.#used.has(key)) this.#drop(key); }, Math.max(0, MAX_AGE_MS - age)).unref();
      this.#finished.set(key, { built, at, timer });
    }
    this.#trim();
  }

  #trim(): void {
    const idle = [...this.#finished.keys()].filter((each) => !this.#used.has(each));
    for (const oldest of idle.slice(0, Math.max(0, idle.length - MAX_PAIRS))) this.#drop(oldest);
  }

  #drop(key: string): void {
    clearTimeout(this.#finished.get(key)?.timer);
    this.#finished.delete(key);
  }
}

const isFresh = (age: number): boolean => age >= 0 && age < MAX_AGE_MS;

const keyOf = (pairId: string, { reviewId, revision, reportId }: ExportRequest): string =>
  JSON.stringify([pairId, reviewId, revision, reportId ?? null]);
