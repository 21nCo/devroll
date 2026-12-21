export const AUTO_ARCHIVE_INTERVAL_MS = 3_600_000;

export interface AutoArchiveSchedule {
  /** Stops the hourly timer. A pass already running is left to finish. */
  stop(): void;
  /** Settles when the pass that is running, if any, has finished. */
  idle(): Promise<void>;
}

/**
 * Runs `pass` once now and then every hour, until stopped. Passes never overlap, and a failed pass is reported
 * and tried again at the next tick, so a busy or damaged library cannot stop the server.
 */
export function startAutoArchive(
  pass: () => Promise<unknown>, onError: (error: unknown) => void, intervalMs = AUTO_ARCHIVE_INTERVAL_MS,
): AutoArchiveSchedule {
  let running: Promise<void> | undefined;
  const run = () => {
    running ??= pass().then(() => undefined, onError).finally(() => { running = undefined; });
  };
  run();
  const timer = setInterval(run, intervalMs);
  // The timer alone never keeps the process alive.
  timer.unref();
  return {
    stop: () => clearInterval(timer),
    idle: () => running ?? Promise.resolve(),
  };
}
