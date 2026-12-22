import { uptime } from "node:os";
import {
  ANNOUNCEMENT_GRACE_SECONDS,
  DEFAULT_ANNOUNCEMENT_SECONDS,
  type Announcement,
} from "@iterbar/core";

/** Schedules `run` after `ms` and returns a function that cancels it. */
export type Schedule = (ms: number, run: () => void) => () => void;

/** `setTimeout` that never keeps the process alive on its own. */
const scheduleTimeout: Schedule = (ms, run) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * Longest wait before the deadline is checked again. Timers stop while the machine is suspended, so one long timer would
 * publish the expiry late by the time it slept.
 */
const EXPIRY_CHECK_MS = 1_000;

/**
 * Milliseconds on a clock that a wall-clock step never moves and that keeps counting while the machine is suspended.
 * `performance.now` does both except on Linux, where it stops during suspend; the system uptime there does not.
 *
 * On Linux `uptime()` reads the fractional `/proc/uptime`, so this clock has 10 ms steps. Only when that file cannot be
 * read does it fall back to whole seconds, and an announcement may then expire up to a second early.
 */
export function suspendAwareElapsed(platform: NodeJS.Platform = process.platform): number {
  return platform === "linux" ? uptime() * 1000 : performance.now();
}

export interface UpdateAnnouncementOptions {
  /** Called with the new current announcement, or `null`, each time it changes. */
  readonly onChange: (announcement: Announcement | null) => void;
  /** Wall clock in epoch milliseconds, for the reported `announcedAt` and `expiresAt` only; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Elapsed-time clock in milliseconds that decides expiry, on reads and in the scheduled expiry alike; defaults to
   * {@link suspendAwareElapsed}, so a wall-clock step neither shortens nor lengthens an announcement and time spent
   * suspended counts.
   */
  readonly elapsed?: () => number;
  /** Runs the expiry; defaults to an unreferenced `setTimeout`. */
  readonly schedule?: Schedule;
}

/**
 * The daemon's one current update announcement, held in memory only: announcements are not feedback, so nothing here
 * touches the store. A new announcement replaces the current one; it expires `etaSeconds` plus
 * {@link ANNOUNCEMENT_GRACE_SECONDS} after it was made, or {@link DEFAULT_ANNOUNCEMENT_SECONDS} without `etaSeconds`,
 * measured on the elapsed-time clock; `expiresAt` reports that deadline in wall-clock time.
 */
export class UpdateAnnouncement {
  readonly #onChange: UpdateAnnouncementOptions["onChange"];
  readonly #now: () => number;
  readonly #elapsed: () => number;
  readonly #schedule: Schedule;
  #current: Announcement | null = null;
  /** When the current announcement expires, on the elapsed-time clock. */
  #deadline = 0;
  #cancelExpiry: (() => void) | undefined;
  #closed = false;

  constructor(options: UpdateAnnouncementOptions) {
    this.#onChange = options.onChange;
    this.#now = options.now ?? Date.now;
    this.#elapsed = options.elapsed ?? (() => suspendAwareElapsed());
    this.#schedule = options.schedule ?? scheduleTimeout;
  }

  /** The current announcement, or `null` once it has expired or been cleared. */
  current(): Announcement | null {
    if (this.#current && this.#elapsed() >= this.#deadline) this.#replace(null);
    return this.#current;
  }

  /** Makes `note` the current announcement, replacing any other, and returns it. */
  announce(note: string, etaSeconds?: number): Announcement {
    const announcedAt = this.#now();
    const lifetimeMs = 1000 * (etaSeconds === undefined ? DEFAULT_ANNOUNCEMENT_SECONDS : etaSeconds + ANNOUNCEMENT_GRACE_SECONDS);
    const announcement: Announcement = {
      note,
      ...(etaSeconds === undefined ? {} : { etaSeconds }),
      announcedAt: new Date(announcedAt).toISOString(),
      expiresAt: new Date(announcedAt + lifetimeMs).toISOString(),
    };
    this.#deadline = this.#elapsed() + lifetimeMs;
    this.#replace(announcement);
    this.#scheduleExpiry(announcement);
    return announcement;
  }

  /** Removes the current announcement; clearing when there is none changes nothing and announces nothing. */
  clear(): void {
    if (this.current()) this.#replace(null);
  }

  /** Cancels a pending expiry, for shutdown. */
  close(): void {
    this.#closed = true;
    this.#cancelExpiry?.();
    this.#cancelExpiry = undefined;
  }

  #scheduleExpiry(announcement: Announcement): void {
    if (this.#closed || this.#current !== announcement) return;
    const delayMs = Math.min(Math.max(Math.ceil(this.#deadline - this.#elapsed()), 0), EXPIRY_CHECK_MS);
    this.#cancelExpiry = this.#schedule(delayMs, () => {
      if (this.#closed || this.#current !== announcement) return;
      this.#cancelExpiry = undefined;
      // Reading it drops it once its deadline has passed.
      if (this.current()) this.#scheduleExpiry(announcement);
    });
  }

  #replace(announcement: Announcement | null): void {
    this.#cancelExpiry?.();
    this.#cancelExpiry = undefined;
    this.#current = announcement;
    this.#onChange(announcement);
  }
}
