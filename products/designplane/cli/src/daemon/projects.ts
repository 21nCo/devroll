import { spawn } from "node:child_process";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { designplaneEndpoints, projectRootRequestSchema, projectsEndpoints, type KnownProject } from "@designplane/core";
import {
  canvasUrl,
  dataDirectoryPath,
  forgetProject,
  listKnownProjects,
  openFilePath,
  PROJECTS_FILE_ENV,
  projectsRegistryFile,
  readDaemonInfo,
  runningDaemonPort,
} from "@designplane/core/node";
import { createProcessEnvironment } from "@devfn/processes";
import { DaemonHttpError, defineRoutes, notFound, readOpenAddress, sendJson, type LocalDaemonInfo, type RouteModule } from "@devroll/local-daemon";
import { AGENTS_FILE_ENV, DEV_ENV_ALLOWLIST } from "../environment.js";
import { readJson } from "./routes.js";

export const START_LOG_FILE = "logs/designplane-dev.log";
const START_TIMEOUT_MS = 30_000;
const START_POLL_MS = 150;
const STOP_GRACE_MS = 5000;

/** The last line the process wrote after `from`, which is what a command that gives up says why. */
async function lastLogLine(log: FileHandle, from: number): Promise<string | null> {
  const { size } = await log.stat();
  const length = Math.min(size - from, 8192);
  if (length <= 0) return null;
  const { buffer } = await log.read(Buffer.alloc(length), 0, length, size - length);
  return buffer.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 400) ?? null;
}

/** What the projects home keeps of a process it started: enough to see that it still runs, and to stop it. */
export interface ProjectProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: () => void): unknown;
}

export interface StartedProject {
  /** The port of the project's daemon. */
  readonly port: number;
  /** The process started for the project, or null when its daemon ran already and nothing was started. */
  readonly process: ProjectProcess | null;
}

export interface StartProjectOptions {
  /** The command-line file run with node as `designplane dev --project <root>`. */
  readonly cliFile: string;
  readonly projectsFile: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Starts `designplane dev` for a project as a process of its own, which outlives this daemon, and resolves with the
 * new daemon's port and the process once it answers. The command is this package's own file run with node, never a shell; it gets
 * the same allow-listed environment as a dev server, and writes to `.designplane/logs/designplane-dev.log`.
 */
export async function startProjectProcess(root: string, options: StartProjectOptions): Promise<StartedProject> {
  const already = await runningDaemonPort(root);
  if (already !== null) return { port: already, process: null };

  const logFile = join(dataDirectoryPath(root), START_LOG_FILE);
  await mkdir(join(logFile, ".."), { recursive: true, mode: 0o700 });
  const log = await open(logFile, "a+", 0o600);
  const logStart = (await log.stat()).size;
  const command = [process.execPath, options.cliFile, "dev", "--project", root];
  const env = createProcessEnvironment({ adapter: "command", command, envAllowlist: [...DEV_ENV_ALLOWLIST, AGENTS_FILE_ENV] }, { [PROJECTS_FILE_ENV]: options.projectsFile }, options.env);
  const ended: { how?: number | string | null } = {};
  try {
    const child = spawn(process.execPath, command.slice(1), { cwd: root, env, detached: true, stdio: ["ignore", log.fd, log.fd] });
    child.once("error", (error) => { ended.how = error.message; });
    child.once("exit", (code, signal) => { ended.how = code ?? signal; });
    child.unref();

    for (const deadline = Date.now() + (options.timeoutMs ?? START_TIMEOUT_MS); ;) {
      const port = await runningDaemonPort(root);
      if (port !== null) return { port, process: child };
      if ("how" in ended) {
        const how = typeof ended.how === "number" ? `exit code ${ended.how}` : String(ended.how);
        const said = await lastLogLine(log, logStart).catch(() => null);
        throw new DaemonHttpError(500, "start_failed", `The project stopped before its canvas was up (${how})${said ? `: ${said.replace(/[.\s]+$/, "")}` : ""}. The log is ${START_LOG_FILE} in the project's .designplane folder.`);
      }
      if (Date.now() >= deadline) {
        child.kill();
        throw new DaemonHttpError(504, "start_timeout", `The project did not start within ${Math.round((options.timeoutMs ?? START_TIMEOUT_MS) / 1000)} seconds. See ${START_LOG_FILE} in the project's .designplane folder.`);
      }
      await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
    }
  } finally {
    await log.close();
  }
}

export interface StartedProjectsOptions {
  readonly readDaemonInfo?: typeof readDaemonInfo;
  readonly fetch?: typeof fetch;
  /** How long the process gets to end after it is asked to shut down, and again after it is signalled. */
  readonly graceMs?: number;
}

/**
 * The processes this daemon started for other projects, by project folder. Only these can be stopped from here: a
 * process is known by the handle its start returned, never by a process id read from a file, which another process
 * may have by now. Nothing is kept across a restart of this daemon.
 */
export class StartedProjects {
  readonly #processes = new Map<string, ProjectProcess>();
  readonly #options: StartedProjectsOptions;

  constructor(options: StartedProjectsOptions = {}) {
    this.#options = options;
  }

  track(root: string, child: ProjectProcess): void {
    this.#processes.set(root, child);
    child.once("exit", () => {
      if (this.#processes.get(root) === child) this.#processes.delete(root);
    });
  }

  /** The process started here for the project, while it has not ended. */
  #running(root: string): ProjectProcess | null {
    const child = this.#processes.get(root);
    if (!child) return null;
    if (child.exitCode === null && child.signalCode === null) return child;
    this.#processes.delete(root);
    return null;
  }

  /** The project's daemon, when it runs in the process started here: the daemon file names that very process. */
  async #daemon(root: string, child: ProjectProcess) {
    if (child.pid === undefined) return null;
    const info = await (this.#options.readDaemonInfo ?? readDaemonInfo)(root);
    return info !== null && info.projectRoot === root && info.pid === child.pid ? info : null;
  }

  /** Whether the project's running daemon is the process this daemon started and still holds. */
  async owns(root: string): Promise<boolean> {
    const child = this.#running(root);
    return child !== null && (await this.#daemon(root, child)) !== null;
  }

  /**
   * Stops the process started here for the project: its own daemon is asked to shut down, which also ends the dev
   * server it started, and a process that is still there after a while is signalled through its handle. False,
   * with nothing asked or signalled, when no such process runs.
   */
  async stop(root: string): Promise<boolean> {
    const child = this.#running(root);
    if (child === null) return false;
    const graceMs = this.#options.graceMs ?? STOP_GRACE_MS;
    let exitSeen = false;
    const exited = new Promise<void>((resolve) => child.once("exit", () => {
      exitSeen = true;
      resolve();
    }));
    const ended = () => exitSeen || child.exitCode !== null || child.signalCode !== null;
    const gone = async (): Promise<boolean> => {
      if (ended()) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); });
      await Promise.race([exited, waited]).finally(() => clearTimeout(timer));
      return ended();
    };

    const daemon = await this.#daemon(root, child);
    if (daemon !== null) {
      void (this.#options.fetch ?? fetch)(new URL(designplaneEndpoints.shutdown.path, canvasUrl(daemon.port)), {
        method: designplaneEndpoints.shutdown.method,
        headers: { authorization: `Bearer ${daemon.token}` },
        signal: AbortSignal.timeout(graceMs),
      }).then((response) => response.body?.cancel(), () => undefined);
      if (await gone()) return true;
    }
    if (ended()) return true;
    child.kill("SIGTERM");
    if (await gone()) return true;
    throw new DaemonHttpError(504, "stop_timeout", `The project did not stop within ${Math.round(graceMs / 1000)} seconds. Stop it in the terminal, or see ${START_LOG_FILE} in the project's .designplane folder.`);
  }
}

export interface ProjectsRoutesOptions {
  /** The project of this daemon. */
  readonly projectRoot: string;
  readonly cliFile: string;
  /** Defaults to the user's registry. */
  readonly projectsFile?: string;
  /** Starts a project and resolves with its daemon's port and its process. Defaults to `startProjectProcess`. */
  readonly start?: (root: string) => Promise<StartedProject>;
  /** The processes started here; defaults to an empty set of its own. */
  readonly started?: StartedProjects;
}

/**
 * The projects home routes: list the registry with what runs, start a listed project, stop one that was started
 * here, forget one.
 */
export function projectsRoutes<Info extends LocalDaemonInfo>(options: ProjectsRoutesOptions): RouteModule<Info> {
  const file = options.projectsFile ?? projectsRegistryFile();
  const start = options.start ?? ((root: string) => startProjectProcess(root, { cliFile: options.cliFile, projectsFile: file }));
  const starting = new Map<string, Promise<number>>();
  const started = options.started ?? new StartedProjects();
  const list = async (): Promise<KnownProject[]> => Promise.all((await listKnownProjects({ file, currentRoot: options.projectRoot })).map(async (project) => ({
    ...project,
    stoppable: !project.current && project.running && await started.owns(project.root),
  })));

  /** A request names a project by its folder; only a folder in the registry is ever acted on. */
  async function listed(root: string): Promise<KnownProject> {
    const project = (await list()).find((candidate) => candidate.root === root);
    if (!project) throw notFound();
    return project;
  }

  return defineRoutes<typeof projectsEndpoints, Info>({
    endpoints: projectsEndpoints,
    handlers: {
      async listProjects({ response, headers }) {
        sendJson(response, 200, { projects: await list() }, headers);
      },

      async startProject({ request, response, headers }) {
        const { root } = await readJson(request, projectRootRequestSchema, "project request");
        const project = await listed(root);
        if (!project.running) {
          let run = starting.get(root);
          if (!run) {
            run = start(root).then(({ port, process: child }) => {
              if (child !== null) started.track(root, child);
              return port;
            }).finally(() => starting.delete(root));
            starting.set(root, run);
          }
          await run;
        }
        sendJson(response, 200, { project: await listed(root) }, headers);
      },

      async openProject({ request, response, headers }) {
        const { root } = await readJson(request, projectRootRequestSchema, "project request");
        const project = await listed(root);
        const url = await readOpenAddress(openFilePath(root));
        // The file is the other project's: only an address of the daemon that runs there now is passed on.
        if (project.canvasUrl === null || !url?.startsWith(project.canvasUrl)) {
          throw new DaemonHttpError(409, "conflict", `${project.name} cannot be opened from here. Run \`designplane dev --open\` in its folder.`);
        }
        sendJson(response, 200, { url }, headers);
      },

      async stopProject({ request, response, headers }) {
        const { root } = await readJson(request, projectRootRequestSchema, "project request");
        if (root === options.projectRoot) throw new DaemonHttpError(409, "conflict", "This project is open here: stop it in the terminal that runs it.");
        const project = await listed(root);
        if (project.running) {
          if (!project.stoppable) {
            throw new DaemonHttpError(409, "not_stoppable", `${project.name} was not started from this list, so it cannot be stopped from here. Stop it in the terminal that runs it.`);
          }
          await started.stop(root);
        }
        sendJson(response, 200, { project: await listed(root) }, headers);
      },

      async forgetProject({ request, response, headers }) {
        const { root } = await readJson(request, projectRootRequestSchema, "project request");
        if (root === options.projectRoot) throw new DaemonHttpError(409, "conflict", "This project is open here: it stays listed while it runs.");
        sendJson(response, 200, { forgotten: await forgetProject(root, file) }, headers);
      },
    },
  }) as RouteModule<Info>;
}
