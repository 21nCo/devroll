import type { BuiltExport, ExportRequest } from "./export.js";

// The two files of one Export sheet are two requests. The first builds the export and the second is served from it, so
// both carry the same time stamp and the same decisions. Finished exports stay in memory only, a few and not for long.

const MAX_PAIRS = 4;
const MAX_AGE_MS = 10 * 60_000;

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
  readonly #building = new Map<string, Promise<T>>();
  /** The oldest first. Only these count toward the limit. */
  readonly #finished = new Map<string, FinishedPair<T>>();
  /** How many tasks run on each pair (`use`). Such a pair is not let go. */
  readonly #used = new Map<string, number>();

  /** The export this pair ID already has for this review, revision and report, or the one `build` makes. */
  get(pairId: string, { reviewId, revision, reportId }: ExportRequest & { revision: number }, now: () => Date,
    build: () => Promise<T>, keep: (result: T) => boolean = () => true, retryIncomplete = false,
  ): Promise<T> {
    const key = keyOf(pairId, { reviewId, revision, reportId });
    const running = this.#building.get(key);
    if (running) return retryIncomplete
      ? running.then((result) => keep(result) ? result : this.get(pairId, { reviewId, revision, reportId }, now, build, keep))
      : running;
    const kept = this.#finished.get(key);
    if (kept) {
      // Timers stand still while the computer sleeps, so the age decides. A clock set back also ends the pair.
      const age = now().getTime() - kept.at;
      if (age >= 0 && age < MAX_AGE_MS) return kept.built;
      this.#drop(key);
    }
    const built = build();
    this.#building.set(key, built);
    // Neither a failed build nor a failure while it is put away may keep the pair or go unhandled.
    built.then((result) => {
      if (keep(result)) this.#finish(key, built, now().getTime());
      else this.#building.delete(key);
    }).catch(() => { this.#building.delete(key); });
    return built;
  }

  /**
   * Runs a task on the pair's export, such as rendering its page, which reads the screenshots. The pair stays until the
   * task is done, however many other pairs finish meanwhile. One that was built for the task is then the newest.
   */
  async use<R>(pairId: string, request: ExportRequest & { revision: number }, now: () => Date, build: () => Promise<T>,
    task: (result: T) => Promise<R>,
  ): Promise<R> {
    const key = keyOf(pairId, request);
    const isNew = !this.#finished.has(key);
    this.#used.set(key, (this.#used.get(key) ?? 0) + 1);
    try {
      return await task(await this.get(pairId, request, now, build));
    } finally {
      const left = this.#used.get(key)! - 1;
      if (left > 0) this.#used.set(key, left);
      else this.#used.delete(key);
      const kept = this.#finished.get(key);
      if (isNew && kept) this.#finish(key, kept.built, kept.at);
      else this.#trim();
    }
  }

  /** Moves the pair to the finished ones, as the newest, and lets the oldest that is not in use go when there are too many. */
  #finish(key: string, built: Promise<T>, at: number): void {
    this.#building.delete(key);
    this.#drop(key);
    this.#finished.set(key, { built, at, timer: setTimeout(() => { if (!this.#used.has(key)) this.#drop(key); }, MAX_AGE_MS).unref() });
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

const keyOf = (pairId: string, { reviewId, revision, reportId }: ExportRequest): string =>
  JSON.stringify([pairId, reviewId, revision, reportId ?? null]);
