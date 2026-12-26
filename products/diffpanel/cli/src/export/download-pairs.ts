import type { BuiltExport, ExportRequest } from "./export.js";

// The two files of one Export sheet are two requests. The first builds the export and the second is served from it, so
// both carry the same time stamp and the same decisions. Finished exports stay in memory only, a few and not for long.

const MAX_PAIRS = 4;
const MAX_AGE_MS = 10 * 60_000;

interface Pair {
  built: Promise<BuiltExport>;
  /** Set when the build is done. Until then the pair stays, so that its other request never starts a second build. */
  finished?: {
    /** The age of the pair counts from here. */
    at: number;
    /** Frees the memory when nobody asks again. */
    timer: NodeJS.Timeout;
  };
}

export class DownloadPairs {
  readonly #pairs = new Map<string, Pair>();

  /** The export this pair ID already has for this review, revision and report, or the one `build` makes. */
  get(pairId: string, { reviewId, revision, reportId }: ExportRequest & { revision: number }, now: () => Date, build: () => Promise<BuiltExport>): Promise<BuiltExport> {
    const key = JSON.stringify([pairId, reviewId, revision, reportId ?? null]);
    const kept = this.#pairs.get(key);
    if (kept) {
      if (!kept.finished) return kept.built;
      // Timers stand still while the computer sleeps, so the age decides. A clock set back also ends the pair.
      const age = now().getTime() - kept.finished.at;
      if (age >= 0 && age < MAX_AGE_MS) return kept.built;
      this.#drop(key, kept);
    }
    const pair: Pair = { built: build() };
    this.#pairs.set(key, pair);
    pair.built.then(() => this.#finish(key, pair, now().getTime()), () => this.#drop(key, pair));
    return pair.built;
  }

  /** Counts the pair among the finished ones, as the newest, and lets the oldest of them go when there are too many. */
  #finish(key: string, pair: Pair, at: number): void {
    if (this.#pairs.get(key) !== pair) return;
    pair.finished = { at, timer: setTimeout(() => this.#drop(key, pair), MAX_AGE_MS).unref() };
    this.#pairs.delete(key);
    this.#pairs.set(key, pair);
    const finished = [...this.#pairs].filter(([, entry]) => entry.finished);
    if (finished.length > MAX_PAIRS) this.#drop(...finished[0]!);
  }

  #drop(key: string, pair: Pair): void {
    clearTimeout(pair.finished?.timer);
    if (this.#pairs.get(key) === pair) this.#pairs.delete(key);
  }
}
