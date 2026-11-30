/**
 * Largest evidence file the bar sends, in bytes: the oldest events of the window are left out past it. Well under the
 * daemon's attachment limit, so a page that logs a lot still gets its comment stored.
 */
export const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
