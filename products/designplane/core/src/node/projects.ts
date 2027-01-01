import { readFile, realpath, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import type { KnownProject } from "../projects.js";
import { readDaemonInfo } from "./daemon-info.js";
import { discoverFrames } from "./frames.js";
import { changeRegistry, writeRegistry } from "./registry.js";

/** Names another registry file; tests set it so the owner's own file is never touched. */
export const PROJECTS_FILE_ENV = "DESIGNPLANE_PROJECTS_FILE";

const REGISTRY_VERSION = 1;
const CONNECT_TIMEOUT_MS = 500;

/** `~/.config/devroll/designplane-projects.json`: per user, beside the agent homes, never inside a repository. */
export function projectsRegistryFile(env: NodeJS.ProcessEnv = process.env): string {
  return env[PROJECTS_FILE_ENV] || join(homedir(), ".config", "devroll", "designplane-projects.json");
}

const registeredProjectSchema = z.object({
  /** The project folder's real path. */
  root: z.string().min(1),
  name: z.string().min(1),
  lastOpenedAt: z.string(),
  /** The port the project's daemon had when it last started. */
  lastPort: z.number().int().min(1).max(65535).nullable().catch(null),
  /** The project-relative frames directory its daemon found; null until a daemon has run. */
  framesDirectory: z.string().min(1).nullable().catch(null),
});
export type RegisteredProject = z.infer<typeof registeredProjectSchema>;

const registryFileSchema = z.object({ projects: z.array(z.unknown()) });

const isDirectory = (path: string) => stat(path).then((found) => found.isDirectory(), () => false);

/** The entries of the file whose folders still exist. A missing or unreadable file counts as empty. */
async function readEntries(file: string): Promise<RegisteredProject[]> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return [];
  }
  const parsed = registryFileSchema.safeParse(json);
  if (!parsed.success) return [];
  const projects: RegisteredProject[] = [];
  for (const entry of parsed.data.projects) {
    const project = registeredProjectSchema.safeParse(entry);
    if (!project.success || projects.some(({ root }) => root === project.data.root)) continue;
    if (await isDirectory(project.data.root)) projects.push(project.data);
  }
  return projects;
}

/** Changes the list, one change at a time in this process and across processes. */
function changeProjects<T>(file: string, change: (projects: RegisteredProject[]) => { projects: RegisteredProject[]; result: T }): Promise<T> {
  return changeRegistry(file, "Designplane projects list", async () => {
    const next = change(await readEntries(file));
    await writeRegistry(file, { schemaVersion: REGISTRY_VERSION, projects: next.projects });
    return next.result;
  });
}

const newestFirst = (a: RegisteredProject, b: RegisteredProject) => b.lastOpenedAt.localeCompare(a.lastOpenedAt) || a.name.localeCompare(b.name);

/** Every known project whose folder still exists, the most recently opened first. Reading changes nothing. */
export async function readProjectsRegistry(file: string = projectsRegistryFile()): Promise<RegisteredProject[]> {
  return (await readEntries(file)).sort(newestFirst);
}

export interface RegisterProjectInput {
  /** The project folder; it must exist. */
  readonly root: string;
  readonly name: string;
  /** The daemon's port, when a daemon registers. */
  readonly port?: number;
  readonly framesDirectory?: string;
  readonly now?: Date;
}

/** Adds the project, or updates its name, last-opened time and what a daemon knows about it. */
export async function registerProject(input: RegisterProjectInput, file: string = projectsRegistryFile()): Promise<RegisteredProject> {
  const root = await realpath(input.root);
  return changeProjects(file, (projects) => {
    const known = projects.find((project) => project.root === root);
    const project: RegisteredProject = {
      root,
      name: input.name,
      lastOpenedAt: (input.now ?? new Date()).toISOString(),
      lastPort: input.port ?? known?.lastPort ?? null,
      framesDirectory: input.framesDirectory ?? known?.framesDirectory ?? null,
    };
    return { projects: [...projects.filter((other) => other.root !== root), project], result: project };
  });
}

/** Removes the project from the registry. Nothing in the folder is touched. False when it was not listed. */
export async function forgetProject(root: string, file: string = projectsRegistryFile()): Promise<boolean> {
  return changeProjects(file, (projects) => {
    const kept = projects.filter((project) => project.root !== root);
    return { projects: kept, result: kept.length !== projects.length };
  });
}

/** Whether something accepts connections on a loopback port. */
export function portAnswers(port: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (answer: boolean) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export interface ProjectLivenessOptions {
  readonly readDaemonInfo?: typeof readDaemonInfo;
  readonly portAnswers?: (port: number) => Promise<boolean>;
}

/**
 * The port of the project's running daemon, or null. Running means `.designplane/daemon.json` is there for this
 * folder, its process is alive and its port accepts a connection. The daemon has no route that answers without
 * its token, so nothing is asked of it; the token in the file is not used and never leaves this function.
 */
export async function runningDaemonPort(root: string, options: ProjectLivenessOptions = {}): Promise<number | null> {
  const info = await (options.readDaemonInfo ?? readDaemonInfo)(root);
  if (!info || info.projectRoot !== root) return null;
  return (await (options.portAnswers ?? portAnswers)(info.port)) ? info.port : null;
}

/** The address of a project's canvas on its own daemon. */
export function canvasUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/** The path with the home directory shortened to `~`. */
export function homeRelativePath(path: string, home: string = homedir()): string {
  if (path === home) return "~";
  return home !== "" && path.startsWith(home.endsWith(sep) ? home : `${home}${sep}`) ? `~${sep}${path.slice(home.length).replace(/^[\\/]+/, "")}` : path;
}

/**
 * How many frame files and screens a registered project has on disk, or null when no daemon has recorded its
 * frames directory yet. The project's config is not loaded: it may be code, and only its own daemon runs it.
 */
export async function countProjectFrames(project: Pick<RegisteredProject, "root" | "framesDirectory">): Promise<{ frames: number; screens: number } | null> {
  if (project.framesDirectory === null) return null;
  try {
    const frames = await discoverFrames(project.root, project.framesDirectory);
    return { frames: frames.length, screens: new Set(frames.map((frame) => frame.screen)).size };
  } catch {
    return null;
  }
}

export interface ListKnownProjectsOptions extends ProjectLivenessOptions {
  readonly file?: string;
  /** The project of the daemon or command that asks; it is listed first. */
  readonly currentRoot?: string | null;
  readonly home?: string;
}

/** The registry with what is true now: which projects run, where their canvas is, and how much they hold. */
export async function listKnownProjects(options: ListKnownProjectsOptions = {}): Promise<KnownProject[]> {
  const registered = await readProjectsRegistry(options.file);
  const projects = await Promise.all(registered.map(async (project): Promise<KnownProject> => {
    const [port, counts] = await Promise.all([runningDaemonPort(project.root, options), countProjectFrames(project)]);
    return {
      root: project.root,
      displayPath: homeRelativePath(project.root, options.home),
      name: project.name,
      lastOpenedAt: project.lastOpenedAt,
      running: port !== null,
      current: project.root === options.currentRoot,
      canvasUrl: port === null ? null : canvasUrl(port),
      frames: counts?.frames ?? null,
      screens: counts?.screens ?? null,
      stoppable: false,
    };
  }));
  return projects.sort((a, b) => Number(b.current) - Number(a.current));
}
