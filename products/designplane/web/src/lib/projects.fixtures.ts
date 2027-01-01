import type { KnownProject } from "@designplane/core";

/** A running project that is not the current one and was not started from this canvas, for tests. */
export function knownProject(overrides: Partial<KnownProject> = {}): KnownProject {
  return {
    root: "/home/someone/Designplane/shop", displayPath: "~/Designplane/shop", name: "shop", lastOpenedAt: "2026-01-01T10:00:00.000Z",
    running: true, current: false, canvasUrl: "http://127.0.0.1:4100/", frames: 5, screens: 2, stoppable: false, ...overrides,
  };
}
