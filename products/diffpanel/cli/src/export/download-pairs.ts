import type { BuiltExport, ExportRequest } from "./export.js";

// The two files of one Export sheet are two requests. The first builds the export and the second is served from it, so
// both carry the same time stamp and the same decisions. Finished exports stay in memory only, a few and not for long.

const MAX_PAIRS = 4;
const MAX_AGE_MS = 10 * 60_000;

interface FinishedPair {
  built: Promise<BuiltExport>;
  /** When the build was done. The age of the pair counts from here. */
  at: number;
  /** Frees the memory when nobody asks again. */
  timer: NodeJS.Timeout;
}

export class DownloadPairs {
  /** A running build stays for its pair, so that the other request never starts a second one. */
  readonly #building = new Map<string, Promise<BuiltExport>>();
  /** The oldest first. Only these count toward the limit. */
  readonly #finished = new Map<string, FinishedPair>();

  /** The export this pair ID already has for this review, revision and report, or the one `build` makes. */
  get(pairId: string, { reviewId, revision, reportId }: ExportRequest & { revision: number }, now: () => Date, build: () => Promise<BuiltExport>): Promise<BuiltExport> {
    const key = JSON.stringify([pairId, reviewId, revision, reportId ?? null]);
    const running = this.#building.get(key);
    if (running) return running;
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
    built.then(() => this.#finish(key, built, now().getTime())).catch(() => { this.#building.delete(key); });
    return built;
  }

  /** Moves the pair to the finished ones, as the newest, and lets the oldest of them go when there are too many. */
  #finish(key: string, built: Promise<BuiltExport>, at: number): void {
    this.#building.delete(key);
    this.#finished.set(key, { built, at, timer: setTimeout(() => this.#drop(key), MAX_AGE_MS).unref() });
    if (this.#finished.size > MAX_PAIRS) this.#drop(this.#finished.keys().next().value!);
  }

  #drop(key: string): void {
    clearTimeout(this.#finished.get(key)?.timer);
    this.#finished.delete(key);
  }
}
