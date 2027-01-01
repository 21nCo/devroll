/** The projects home: every Designplane project on this machine, read through this project's own daemon. */
import { knownProjectSchema, projectAddressSchema, projectsEndpoints, type KnownProject } from "@designplane/core";
import { z } from "zod";
import { daemonCaller, read, type ApiOptions } from "./api";

export interface ProjectsApi {
  /** The current project first, then the most recently opened. */
  list(): Promise<KnownProject[]>;
  /** Starts a stopped project and resolves once its canvas answers. */
  start(root: string): Promise<KnownProject>;
  /** Stops a project this daemon started and resolves with it once its process has ended. */
  stop(root: string): Promise<KnownProject>;
  /** An address that opens a running project's canvas, once. */
  address(root: string): Promise<string>;
  /** Takes the project off the list. Its folder is not touched. */
  forget(root: string): Promise<void>;
}

export function createProjectsApi(options: ApiOptions): ProjectsApi {
  const call = daemonCaller(options);
  return {
    async list() {
      const { status, body } = await call(projectsEndpoints.listProjects);
      return read(z.array(knownProjectSchema), body, "projects", status);
    },
    async start(root) {
      const { status, body } = await call(projectsEndpoints.startProject, { root });
      return read(knownProjectSchema, body, "project", status);
    },
    async stop(root) {
      const { status, body } = await call(projectsEndpoints.stopProject, { root });
      return read(knownProjectSchema, body, "project", status);
    },
    async address(root) {
      const { status, body } = await call(projectsEndpoints.openProject, { root });
      return read(projectAddressSchema, body, "url", status);
    },
    async forget(root) {
      await call(projectsEndpoints.forgetProject, { root });
    },
  };
}

const UNITS: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [["year", 31_536_000], ["month", 2_592_000], ["day", 86_400], ["hour", 3600], ["minute", 60]];

/** "3 hours ago" for an ISO time; "just now" under a minute, and nothing for a time that cannot be read. */
export function timeAgo(iso: string, now: number = Date.now(), locale = "en"): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-Math.floor(seconds / size), unit);
  }
  return "just now";
}

/** "2 screens, 5 frames", or null when the counts are not known. */
export function contentSummary(project: Pick<KnownProject, "frames" | "screens">): string | null {
  if (project.frames === null || project.screens === null) return null;
  if (project.frames === 0) return "No frames yet";
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  return `${plural(project.screens, "screen")}, ${plural(project.frames, "frame")}`;
}
