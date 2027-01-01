import { unwatchFile, watchFile } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ASSETS_FILE_NAME, START_COMMAND_META, WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX, type DesignplaneEvent } from "@designplane/core";
import { dataDirectoryPath, loadProjectConfig, openFilePath, pluginsRegistryFile, PROJECTS_FILE_ENV, projectsRegistryFile, registerProject, resolveFramesDirectory, type DesignplaneDaemonInfo } from "@designplane/core/node";
import type { IterationEvent } from "@devroll/iteration";
import { createIterationService, daemonAdapters, type IterationServiceOptions } from "@devroll/iteration/server";
import {
  composeRoutes,
  createPageAccess,
  defineRoutes,
  OPEN_PATH,
  PROOF_PATH,
  serveStaticDirectory,
  startLocalDaemon,
  type LocalDaemonInfo,
} from "@devroll/local-daemon";
import { createEventHub } from "@devroll/local-daemon/events";
import type { AgentAdapter } from "@devroll/harness";
import { agentsFile } from "../environment.js";
import { cliFile as ownCliFile, packageVersion, webDirectory as ownWebDirectory } from "../paths.js";
import { agentSystemPrompt, homeRegistration, MCP_SERVER_NAME, mcpServerCommand, ownToolAllowed } from "./agents.js";
import { projectsRoutes } from "./projects.js";
import { designplaneRoutes, ProjectState, toHttpError } from "./routes.js";
import { createPlaywrightProvider, type ScreenshotProvider } from "./screenshots.js";
import { FolderSet, watchDirectory } from "./watcher.js";

export const CHECKPOINT_REF_PREFIX = "refs/designplane/checkpoints/";
export const MAX_AGENT_SESSIONS = 3;
export const ITERATION_PREFIX = "/iteration";

/** By agent kind: `claude-code`, `codex`, and the kind of any adapter the user's adapters file names. */
export type AgentAdapters = Readonly<Record<string, AgentAdapter>>;

export interface StartDesignplaneDaemonOptions {
  /** The project whose frames the daemon serves. It must exist. */
  readonly projectRoot: string;
  /** Defaults to a free port. */
  readonly port?: number;
  /** Receives unexpected errors, which clients only see as `internal`. Defaults to writing them to stderr. */
  readonly onError?: (error: unknown) => void;
  /** The agent CLIs sessions run on. Defaults to Claude Code and Codex from @devroll/harness. */
  readonly adapters?: AgentAdapters;
  /**
   * The user's list of further adapters; `null` loads none. Defaults to `~/.config/devroll/adapters.json`, and to
   * none when `adapters` is given.
   */
  readonly adaptersFile?: string | null;
  /** Where screenshots come from. Defaults to headless Chromium through playwright-core. */
  readonly screenshots?: ScreenshotProvider;
  /** The built canvas app. Defaults to the one this package ships. */
  readonly webDirectory?: string;
  /** The command-line file agents run as the MCP server. Defaults to this package's own. */
  readonly cliFile?: string;
  /** The Codex executable used to register the MCP server in a Codex home. */
  readonly codexExecutable?: string;
  /** The per-user list of projects the daemon adds its project to. Defaults to the user's own. */
  readonly projectsFile?: string;
  /** The command a person started this with, for the page to name. The page names `designplane dev` without it. */
  readonly startCommand?: string;
  readonly fetch?: typeof fetch;
}

/** Writes the start command into the page's document, where the page finds it also when it has no key. */
function withStartCommand(command: string): (html: string) => string {
  const content = command.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
  return (html) => html.replace("</head>", () => `<meta name="${START_COMMAND_META}" content="${content}" /></head>`);
}

/** What only this package's own tests set. It names a private package, so it is no part of the published types. */
export interface DaemonOptions extends StartDesignplaneDaemonOptions {
  readonly iteration?: Partial<IterationServiceOptions>;
}

export interface RunningDesignplaneDaemon {
  /** What `.designplane/daemon.json` holds, with the dev server origin as it is now. */
  readonly info: DesignplaneDaemonInfo;
  /** `http://127.0.0.1:<port>`: the canvas, for a page or client that has the token. */
  readonly url: string;
  /** Resolves once the daemon has shut down. */
  readonly closed: Promise<void>;
  /** Stops agent sessions, closes event streams and the browser, and removes `daemon.json`. Idempotent. */
  close(): Promise<void>;
}

async function defaultAdapters(): Promise<AgentAdapters> {
  const [{ claudeCode }, { codex }] = await Promise.all([import("@devroll/harness/claude-code"), import("@devroll/harness/codex")]);
  return { "claude-code": claudeCode, codex };
}

/** The canvas page's content security policy: it may frame and call the project's dev server, and nothing else. */
export function canvasCsp(port: number, registeredOrigins: readonly string[]): string {
  // A source list cannot name a bracketed IPv6 host; the canvas reaches the dev server by its IPv4 or name origin.
  const devOrigins = registeredOrigins.filter((origin) => !origin.includes("["));
  const sockets = devOrigins.map((origin) => origin.replace(/^http/, "ws"));
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    `connect-src ${["'self'", `ws://127.0.0.1:${port}`, ...devOrigins, ...sockets].join(" ")}`,
    `frame-src ${devOrigins.length > 0 ? devOrigins.join(" ") : "'none'"}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

async function prepareDataDirectory(projectRoot: string): Promise<string> {
  const directory = dataDirectoryPath(projectRoot);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Everything in the folder is local state; a project never commits it.
  await writeFile(join(directory, ".gitignore"), "*\n", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  return directory;
}

/**
 * Starts the Designplane daemon for a project: a loopback server with a per-start token that serves the canvas app
 * (which only the user can open, through `.designplane/open.html`), the frame and layout routes, the iteration routes under `/iteration`, and one event stream for all of them. Fails
 * with code `EEXIST` when a daemon already runs for the project.
 */
export function startDesignplaneDaemon(options: StartDesignplaneDaemonOptions): Promise<RunningDesignplaneDaemon> {
  return startDaemon(options);
}

export async function startDaemon(options: DaemonOptions): Promise<RunningDesignplaneDaemon> {
  const projectRoot = await realpath(options.projectRoot);
  const config = await loadProjectConfig(projectRoot);
  const framesDirectory = resolveFramesDirectory(config);
  const dataDirectory = await prepareDataDirectory(projectRoot);
  const version = packageVersion();
  const cliFile = options.cliFile ?? ownCliFile;
  const projectsFile = options.projectsFile ?? projectsRegistryFile();
  const onError = options.onError ?? ((error: unknown) => {
    process.stderr.write(`designplane daemon: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  });

  let address: LocalDaemonInfo | undefined;
  const access = createPageAccess({
    openFile: openFilePath(projectRoot),
    isPage: (pathname) => pathname === "/",
    isAsset: (pathname) => pathname.startsWith("/assets/"),
  });
  const hub = createEventHub<DesignplaneEvent | IterationEvent>({
    protocol: WS_PROTOCOL,
    tokenProtocolPrefix: WS_TOKEN_PROTOCOL_PREFIX,
  });
  const screenshots = options.screenshots ?? createPlaywrightProvider();
  // A plugin or a picture that cannot be read stops neither the canvas nor the frames.
  const refreshPlaces = () => void state.refreshPlaces().catch(onError);
  const folders = new FolderSet(refreshPlaces);
  const state: ProjectState = new ProjectState({
    projectRoot, framesDirectory, config, version, screenshots,
    pluginsFile: pluginsRegistryFile({ [PROJECTS_FILE_ENV]: projectsFile }),
    watchFolders: (next) => folders.set(next),
    publish: (event) => hub.publish(event),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  await state.prime();
  await state.refreshPlaces().catch(onError);

  const agentChat = config.agentChat === true;
  const adapters = agentChat ? await daemonAdapters({ given: options.adapters, builtIn: defaultAdapters, file: options.adaptersFile }) : {};
  const registration = homeRegistration(cliFile, adapters, options.codexExecutable);
  let lockTaken: (held: boolean) => void = () => undefined;
  const holdsLock = new Promise<boolean>((resolve) => { lockTaken = resolve; });
  const iteration = createIterationService({
    ownsData: holdsLock,
    dataDirectory,
    projectRoot,
    publish: (event: IterationEvent) => hub.publish(event),
    adapters,
    mcpServers: () => ({ [MCP_SERVER_NAME]: mcpServerCommand(cliFile, projectRoot) }),
    registerMcpInHome: registration.registerMcpInHome,
    isMcpRegistered: registration.isMcpRegistered,
    systemPrompt: () => agentSystemPrompt(framesDirectory),
    autoApprove: ownToolAllowed,
    ...(agentChat ? { homesFile: agentsFile() } : {}),
    passOnUnread: true,
    prefix: ITERATION_PREFIX,
    onError,
    checkpointRefPrefix: CHECKPOINT_REF_PREFIX,
    maxSessions: MAX_AGENT_SESSIONS,
    ...options.iteration,
    agentChat,
  });

  const page = serveStaticDirectory({
    directory: options.webDirectory ?? ownWebDirectory,
    indexFallback: "index.html",
    immutablePrefix: "assets/",
    ...(options.startCommand ? { document: withStartCommand(options.startCommand) } : {}),
    csp: () => canvasCsp(address?.port ?? 0, state.devOrigins()),
  });
  const framesRoot = join(projectRoot, framesDirectory);
  const watcher = watchDirectory(framesRoot, () => {
    void state.refresh().catch(onError);
    refreshPlaces();
  });
  // Linux's recursive watcher can keep watching the old inode after a file is replaced.
  const assetsFile = join(framesRoot, ASSETS_FILE_NAME);
  watchFile(assetsFile, { interval: 2000, persistent: false }, refreshPlaces);

  const cleanUp = async (): Promise<void> => {
    // A start that failed took no lock; closing the service waits for that answer.
    lockTaken(false);
    watcher.close();
    unwatchFile(assetsFile, refreshPlaces);
    folders.close();
    await Promise.allSettled([iteration.close(), screenshots.close(), access.close()]);
  };
  const daemon = await startLocalDaemon({
    name: "designplane",
    dataDirectory,
    // A new port at each start: another program may have listened on the last one and left something in the browser for that address.
    ...(options.port === undefined ? {} : { port: options.port }),
    allowOwnOrigin: true,
    describe: (base): DesignplaneDaemonInfo => {
      address = base;
      access.listening(base);
      return { ...base, projectRoot, devServerOrigin: null, version };
    },
    routes: composeRoutes<DesignplaneDaemonInfo>([
      designplaneRoutes<DesignplaneDaemonInfo>(state),
      projectsRoutes<DesignplaneDaemonInfo>({ projectRoot, cliFile, projectsFile }),
      iteration.routes,
      defineRoutes({
        endpoints: { open: { method: "POST", path: OPEN_PATH }, prove: { method: "GET", path: `${PROOF_PATH}/:value` }, web: { method: "GET", path: "/*path" } },
        handlers: { open: (context) => access.open(context), prove: (context, params) => access.prove(context, params), web: (context, params) => page(context, params) },
      }),
    ]),
    readToken: (request) => access.readToken(request),
    forbiddenOriginMessage: "Browser requests must come from the canvas or from an origin registered with POST /origins",
    mapError: toHttpError,
    onError,
    upgrade: hub.upgrade,
    onClose: cleanUp,
  }).catch(async (error: unknown) => {
    await cleanUp();
    throw error;
  });
  // The lock is this daemon's now: what the last run left half done may be put right.
  lockTaken(true);
  await access.publish().catch(async (error: unknown) => {
    await daemon.close();
    throw error;
  });
  // The projects home of every canvas lists this project from now on; a list that cannot be written stops nothing.
  await registerProject({ root: projectRoot, name: await state.name(), port: daemon.info.port, framesDirectory }, projectsFile).catch(onError);

  const started = daemon.info;
  return {
    info: Object.freeze({
      ...started,
      get devServerOrigin() {
        return state.devServerOrigin;
      },
    }),
    url: daemon.url,
    closed: daemon.closed,
    close: () => daemon.close(),
  };
}
