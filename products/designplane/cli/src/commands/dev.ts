import { spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { designplaneEndpoints, type ProjectInfo } from "@designplane/core";
import { dataDirectoryPath, loadProjectConfig, openFileUrl, PROJECTS_FILE_ENV, projectsRegistryFile, readDaemonInfo, runningDaemonPort } from "@designplane/core/node";
import { ProcessSupervisor, type ManagedProcess } from "@devfn/processes";
import { startDesignplaneDaemon, type RunningDesignplaneDaemon } from "../daemon/index.js";
import { DEV_ENV_ALLOWLIST } from "../environment.js";
import { UsageError } from "./shared.js";

/** How long an already running dev server gets to register before `designplane dev` starts one itself. */
const REGISTER_MOMENT_MS = 1500;
/** How long a dev server that `designplane dev` started gets to come up and register. */
const DEV_SERVER_READY_MS = 60_000;
const POLL_MS = 200;
const DEV_SERVER_NAME = "dev-server";

const LOCKFILE_COMMANDS: readonly (readonly [string, readonly string[]])[] = [
  ["pnpm-lock.yaml", ["pnpm", "run", "dev"]],
  ["yarn.lock", ["yarn", "run", "dev"]],
  ["bun.lock", ["bun", "run", "dev"]],
  ["bun.lockb", ["bun", "run", "dev"]],
  ["package-lock.json", ["npm", "run", "dev"]],
];

/**
 * The command that starts the project's dev server: `devCommand` from the config, else the `dev` script of
 * package.json run with the package manager the lockfile names (npm without one). Null when there is no `dev` script.
 */
export async function detectDevCommand(projectRoot: string, configured?: readonly string[]): Promise<string[] | null> {
  if (configured && configured.length > 0) return [...configured];
  let scripts: Record<string, unknown> | undefined;
  try {
    scripts = (JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts;
  } catch {
    return null;
  }
  if (typeof scripts?.dev !== "string") return null;
  for (const [lockfile, command] of LOCKFILE_COMMANDS) {
    if (await stat(join(projectRoot, lockfile)).then(() => true, () => false)) return [...command];
  }
  return ["npm", "run", "dev"];
}

/** Set for the dev server `designplane dev` starts, to the project it is for: that dev server must not start another. */
export const DEV_MARKER = "DESIGNPLANE_DEV_PROJECT";

/** Names the command that opened Designplane when it was not `designplane dev` itself, such as a script around it. */
export const START_COMMAND_ENV = "DESIGNPLANE_START_COMMAND";

/** The project's running daemon. A `daemon.json` left by a crash does not count, also when its process id is in use again. */
export async function findDaemon(projectRoot: string) {
  return await runningDaemonPort(await realpath(projectRoot)) === null ? null : readDaemonInfo(projectRoot);
}

/** False when nothing listens at `origin` any more: a dev server that was stopped does not say goodbye to the daemon. */
export async function answers(origin: string): Promise<boolean> {
  return fetch(origin, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(2000) }).then(() => true, (error: unknown) => {
    const { cause } = error as { cause?: { code?: string; errors?: { code?: string }[] } };
    return ![cause?.code, ...(cause?.errors ?? []).map(({ code }) => code)].includes("ECONNREFUSED");
  });
}

export interface DevOptions {
  readonly projectRoot: string;
  /** false: never start the project's dev server. */
  readonly server?: boolean;
  readonly port?: number;
  readonly open?: boolean;
  /** Called for each thing worth telling the user; `data` is what `--json` prints for it. */
  readonly report: (message: string, data?: Record<string, unknown>) => void;
  /** Ends the command; defaults to SIGINT and SIGTERM. */
  readonly signal?: AbortSignal;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function stopSignal(): AbortSignal {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, () => controller.abort());
  return controller.signal;
}

/** Every account can read the arguments of a running program, so this is given the file that opens the canvas, never its key. */
function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    spawn(command, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    // The URL was printed; opening it is a convenience.
  }
}

/**
 * `designplane dev`: starts the project's daemon (or finds the one already running), makes sure a dev server is
 * registered with it (starting the project's own dev command when none registers within a moment), prints the
 * address that opens the canvas and stays until it is stopped. On exit it stops what it started and nothing else.
 */
export async function runDev(options: DevOptions): Promise<number> {
  const { projectRoot, report } = options;
  const signal = options.signal ?? stopSignal();
  if (process.env[DEV_MARKER] === await realpath(projectRoot)) {
    throw new UsageError("The project's dev command starts `designplane dev` again. Set devCommand in designplane.config to the command that starts Vite, such as [\"npx\", \"vite\"].");
  }
  const config = await loadProjectConfig(projectRoot);

  let daemon: RunningDesignplaneDaemon | undefined;
  let address = await findDaemon(projectRoot);
  if (!address) {
    try {
      const startCommand = process.env[START_COMMAND_ENV]?.trim();
      daemon = await startDesignplaneDaemon({ projectRoot, ...(startCommand ? { startCommand } : {}), ...(options.port === undefined ? {} : { port: options.port }) });
      address = daemon.info;
    } catch (error) {
      // Another start won the race: use that daemon.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      address = await findDaemon(projectRoot);
      if (!address) throw new Error("A Designplane daemon is starting for this project. Try again in a moment.", { cause: error });
    }
  } else if (options.port !== undefined && options.port !== address.port) {
    throw new UsageError(`A Designplane daemon already runs for this project on port ${address.port}. Stop it to use --port ${options.port}.`);
  }
  const url = `http://${address.host}:${address.port}`;
  const { token } = address;

  const devServerOrigin = async (): Promise<string | null> => {
    if (daemon) return daemon.info.devServerOrigin;
    try {
      const response = await fetch(new URL(designplaneEndpoints.info.path, url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      const origin = response.ok ? ((await response.json()) as ProjectInfo).devServerOrigin : null;
      return origin !== null && await answers(origin) ? origin : null;
    } catch {
      return null;
    }
  };
  const registered = async (withinMs: number): Promise<string | null> => {
    for (const deadline = Date.now() + withinMs; ;) {
      const origin = await devServerOrigin();
      if (origin || signal.aborted || Date.now() >= deadline) return origin;
      await sleep(POLL_MS, signal);
    }
  };

  const supervisor = new ProcessSupervisor();
  let devServer: ManagedProcess | undefined;
  try {
    let origin = await registered(options.server === false ? 0 : REGISTER_MOMENT_MS);
    if (!origin && options.server !== false && !signal.aborted) {
      const command = await detectDevCommand(projectRoot, config.devCommand);
      if (!command) {
        report("No dev server is registered and the project has no dev command. Add a \"dev\" script to package.json or devCommand to designplane.config, or start the dev server yourself.");
      } else {
        report(`Starting the dev server: ${command.join(" ")} (log: .designplane/logs/${DEV_SERVER_NAME}.log)`);
        devServer = await supervisor.start({
          name: DEV_SERVER_NAME,
          spec: { adapter: "command", command, envAllowlist: DEV_ENV_ALLOWLIST, env: { [DEV_MARKER]: await realpath(projectRoot), [PROJECTS_FILE_ENV]: resolve(projectsRegistryFile()) } },
          root: projectRoot,
          runtimeDir: dataDirectoryPath(projectRoot),
          signal,
        });
        origin = await registered(DEV_SERVER_READY_MS);
        if (!origin && !signal.aborted) {
          report("The dev server has not registered with Designplane. Check that the Vite config uses the designplane() plugin (run `designplane init`), and see the log.");
        }
      }
    }
    const open = openFileUrl(projectRoot);
    report(`Designplane canvas: ${open}`, { url, open, devServerOrigin: origin, startedDaemon: daemon !== undefined, startedDevServer: devServer !== undefined });
    if (options.open) openInBrowser(open);

    // Nothing of ours to keep alive: the daemon and the dev server belong to other processes.
    if (!daemon && !devServer) return 0;
    await Promise.race([
      new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }))),
      ...(daemon ? [daemon.closed] : []),
    ]);
    return 0;
  } finally {
    if (devServer) await supervisor.stop(devServer).catch((error: unknown) => report(`The dev server could not be stopped: ${(error as Error).message}`));
    await daemon?.close();
  }
}
