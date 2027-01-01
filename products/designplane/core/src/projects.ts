import { z } from "zod";

/**
 * The projects home: every Designplane project this user has opened on this machine, from the per-user registry.
 * Each project has its own daemon on its own port, so a project is opened by a link to that daemon's own page.
 */
export const projectsEndpoints = Object.freeze({
  /** → `{ projects: KnownProject[] }`, the current project first, then the most recently opened. */
  listProjects: { method: "GET", path: "/projects" },
  /** Body `{ root }` of a listed project that is not running → `{ project }` once its daemon answers. */
  startProject: { method: "POST", path: "/projects/start" },
  /** Body `{ root }` of a listed project that runs → `{ url }`, an address that opens its canvas once. */
  openProject: { method: "POST", path: "/projects/open" },
  /** Body `{ root }` → `{ forgotten }`. Removes the entry from the registry; the folder is not touched. */
  forgetProject: { method: "POST", path: "/projects/forget" },
  /**
   * Body `{ root }` of a listed project that is `stoppable` → `{ project }` once its process has ended. Refused for
   * the daemon's own project and for a running project this daemon did not start.
   */
  stopProject: { method: "POST", path: "/projects/stop" },
} as const);

export const knownProjectSchema = z.object({
  /** The project folder's real path. */
  root: z.string().min(1),
  /** The folder with the home directory shortened to `~`, for display. */
  displayPath: z.string(),
  name: z.string(),
  /** ISO time a daemon last started for the project, or the project was created or set up. */
  lastOpenedAt: z.string(),
  /** Whether the project's daemon answers now. */
  running: z.boolean(),
  /** The project of the daemon that answers. */
  current: z.boolean(),
  /** `http://127.0.0.1:<port>/` while the project runs. It says how to open the canvas; `openProject` opens it. */
  canvasUrl: z.string().nullable(),
  /** Frame files and the screens they belong to, counted on disk; null when the frames directory is not known yet. */
  frames: z.number().int().min(0).nullable(),
  screens: z.number().int().min(0).nullable(),
  /**
   * Whether the daemon that answers can stop the project: it runs, it is not that daemon's own project, and that
   * daemon started its process and still holds it. Always false outside a daemon's list.
   */
  stoppable: z.boolean(),
});
export type KnownProject = z.infer<typeof knownProjectSchema>;

export const projectsListSchema = z.object({ projects: z.array(knownProjectSchema) });
export const projectAddressSchema = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/#/);
export const projectRootRequestSchema = z.object({ root: z.string().min(1).max(4096) });
