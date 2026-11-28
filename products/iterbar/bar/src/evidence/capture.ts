import { EVIDENCE_WINDOW_AFTER_MS, EVIDENCE_WINDOW_BEFORE_MS } from "@iterbar/core";
import type { EvidenceRecorder, EvidenceSnapshot } from "./recorder.js";

/** What a comment's evidence shows: still being collected, ready to send, or removed by the user. */
export type EvidenceState = "collecting" | "ready" | "removed";

export interface EvidenceCaptureOptions {
  /** Aborted when the comment is withdrawn (its pick cancelled or replaced). */
  readonly signal?: AbortSignal;
  /** Called once, when the capture is ready or removed. */
  readonly onSettle?: () => void;
  readonly now?: () => number;
}

/**
 * The evidence of a comment sent at `anchor` (Send pressed, or Send all for the drafts in the tray). It is ready
 * {@link EVIDENCE_WINDOW_AFTER_MS} later, holding what happened from {@link EVIDENCE_WINDOW_BEFORE_MS} before the
 * anchor until then. Until it is sent the user can remove it, and the comment goes without evidence.
 */
export class EvidenceCapture {
  readonly anchor: number;
  /** Settles once the evidence is ready or removed. Never rejects. */
  readonly #settled: Promise<void>;
  readonly #recorder: EvidenceRecorder;
  readonly #now: () => number;
  #state: EvidenceState = "collecting";
  #snapshot: EvidenceSnapshot | null = null;
  #finish: (removed: boolean) => void = () => {};

  constructor(recorder: EvidenceRecorder, options: EvidenceCaptureOptions) {
    this.#recorder = recorder;
    this.#now = options.now ?? Date.now;
    this.anchor = this.#now();
    this.#settled = new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => this.#finish(true);
      const { signal } = options;
      this.#finish = (removed) => {
        if (this.#state !== "collecting") return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (removed) {
          this.#state = "removed";
        } else {
          try {
            this.#snapshot = this.#recorder.snapshot(this.anchor);
            this.#state = "ready";
          } catch {
            // Evidence that cannot be serialized is left out rather than holding the comment back.
            this.#state = "removed";
          }
        }
        resolve();
        options.onSettle?.();
      };
      if (signal?.aborted) {
        this.#finish(true);
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      // A timer can fire early by the page's clock; the window's end is checked against the clock, not the timer.
      const wait = (): void => {
        const left = this.anchor + EVIDENCE_WINDOW_AFTER_MS - this.#now();
        if (left > 0) timer = setTimeout(wait, left);
        else this.#finish(false);
      };
      wait();
    });
  }

  get state(): EvidenceState {
    return this.#state;
  }

  /** Events in the evidence: the ones attached once ready, those recorded so far while it is being collected. */
  get eventCount(): number {
    if (this.#snapshot) return this.#snapshot.window.eventCount;
    if (this.#state === "removed") return 0;
    const until = Math.min(this.#now(), this.anchor + EVIDENCE_WINDOW_AFTER_MS);
    return this.#recorder.events(this.anchor - EVIDENCE_WINDOW_BEFORE_MS, until).length;
  }

  /** Drops the evidence (also one already ready): the comment is sent without it. */
  remove(): void {
    if (this.#state === "ready") {
      this.#state = "removed";
      this.#snapshot = null;
      return;
    }
    this.#finish(true);
  }

  /**
   * The snapshot to send, read when the comment is posted: `null` while it is being collected and once it is removed,
   * also after being ready, so a removal at any moment before the post wins.
   */
  get snapshot(): EvidenceSnapshot | null {
    return this.#state === "ready" ? this.#snapshot : null;
  }

  /** Settles once the evidence is ready or removed; read {@link snapshot} right before posting, not earlier. */
  async ready(): Promise<void> {
    await this.#settled;
  }
}
