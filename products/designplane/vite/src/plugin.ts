import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSET_ROUTE_PREFIX, FRAME_FILE_PATTERN, FRAME_ROUTE_PREFIX, FRAMES_INDEX_ROUTE, LAYOUT_FILE_NAME, PLACE_ROUTE_PREFIX, PLUGIN_CONFIG_ROUTE, SCREEN_ROUTE_PREFIX, SCREENS_INDEX_ROUTE,
  type Frame, type LayoutFile, type ProjectConfig,
} from "@designplane/core";
import {
  CONFIG_FILE_NAMES, dataDirectoryPath, discoverFrames, isInside, loadProjectConfig, normaliseFramesDirectory, normaliseLayout, readLayout,
  resolveFramesDirectory, screenFrames,
} from "@designplane/core/node";
import { isFileLoadingAllowed, normalizePath, type HtmlTagDescriptor, type Plugin, type ResolvedConfig, type ViteDevServer } from "vite";
import { CliMissingError, DaemonLink, type DaemonAccess } from "./daemon.js";
import { sameOriginRefusal, sendHtml, sendJson, type PluginConfigResponse } from "./endpoint.js";
import {
  CLIENT_ID, fileImport, frameFilesGlob, frameIdOfModule, frameIdOfWrappedModule, frameModuleCode, frameNotFoundHtml, framePageHtml, frameSources,
  matchFrameRoute, matchScreenRoute, scanEntries, screenModuleCode, screenNotFoundHtml, screenOfModule, screenPageHtml, wrappedFrameCode,
  FRAME_MODULE_PREFIX, SCREEN_MODULE_PREFIX, SCREENS_EVENT, WRAPPED_MODULE_PREFIX,
} from "./frames.js";
import { DATA_DENY_PATTERN, dataGuard, isDataFile, VITE_DEFAULT_FS_DENY } from "./guard.js";
import { checkOrigins, devServerOrigins } from "./origins.js";
import { PLACE_MODULE_ID, servePlace, type FillPlace } from "./places.js";

export interface DesignplanePluginOptions {
  /**
   * The project the Designplane daemon serves: where `designplane.config.*`, the frames directory and
   * `.designplane/` are. Relative to Vite's root; defaults to Vite's root.
   */
  readonly projectRoot?: string;
  /** Where frame files are, relative to the project root. Defaults to the config's `framesDirectory`, then `src/design`. */
  readonly framesDirectory?: string;
  /** More origins the dev server's pages are opened from, such as a tunnel, besides the URLs Vite prints. */
  readonly origins?: readonly string[];
}

const RESOLVED_CLIENT_ID = "\0designplane:client";
/** Where Vite serves the resolved client module, which is also what an import of it is rewritten to. */
const RESOLVED_PLACE_ID = `\0${PLACE_MODULE_ID}`;
const CLIENT_URL = `@id/${RESOLVED_CLIENT_ID.replace("\0", "__x00__")}`;
/** A browser script of this package: beside this file once built, as a TypeScript source in a checkout. */
const browserFile = (name: string) => [`./${name}.js`, `./${name}.ts`]
  .map((file) => fileURLToPath(new URL(file, import.meta.url))).find((file) => existsSync(file)) ?? "";
const RUNTIME_FILE = browserFile("runtime");
const PLACE_PAGE_FILE = browserFile("place-page");
/** The part of {@link DaemonLink} a dev server uses. */
export type DevServerLink = Pick<DaemonLink, "connect" | "close">;

/** What tests replace. */
export interface PluginInternals {
  /** Makes a dev server's link to the daemon. */
  readonly createLink?: (projectRoot: string) => DevServerLink;
  /** Fills a plugin's page. A test of the locks serves a page as it is written, past the check. */
  readonly fillPlace?: FillPlace;
}

const CLI_HINT = "Run `npx designplane dev` to start the Designplane canvas.";
/** How long the plugin waits for Vite to resolve its URLs after the server starts listening. */
const URLS_WAIT_MS = 2000;

/** A path below Vite's `base`, which in dev is an absolute path (`/`, `/app/`). */
function withBase(base: string, path: string): string {
  return `${base.endsWith("/") ? base : `${base}/`}${path.replace(/^\//, "")}`;
}

/** The request's path below Vite's `base`, without its query; `null` for a path outside the base. */
function pathBelowBase(url: string, base: string): string | null {
  const path = url.split(/[?#]/, 1)[0] ?? "";
  if (base === "/" || base === "") return path;
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return path.startsWith(prefix) ? `/${path.slice(prefix.length)}` : null;
}

/**
 * Where a frame's or a screen's page is, for a request that names it from the server's root while Vite has a `base`
 * (`/__designplane/frame/landing/hero` under `/app/`); `null` for any other request. The daemon tells the canvas, the
 * screenshots and the CLI a frame's path without the base, so they ask here and are sent on. (A frame's module has no
 * such redirect: the daemon is told the base when the dev server registers, and asks for the module below it.)
 * The query goes along; a browser keeps the fragment, which carries the tile's nonce, across the redirect.
 */
function pageBelowBase(method: string | undefined, url: string, base: string): string | null {
  if (method !== "GET" && method !== "HEAD") return null;
  // A base that is a path of this server: a redirect then never leaves it.
  if (!base.startsWith("/") || base.startsWith("//")) return null;
  const path = url.split(/[?#]/, 1)[0] ?? "";
  if (pathBelowBase(url, base) !== null || (matchFrameRoute(path) === null && matchScreenRoute(path) === null && !path.startsWith(PLACE_ROUTE_PREFIX) && !path.startsWith(ASSET_ROUTE_PREFIX))) return null;
  return withBase(base, url);
}

/**
 * The client module: starts the runtime, which follows links between screens on the previews, answers the canvas
 * that frames the page, and is idle on every other page. The screens' paths are read again when the layout changes.
 */
export function clientModuleCode(runtimeFile: string, base: string): string {
  const options = {
    configUrl: withBase(base, PLUGIN_CONFIG_ROUTE),
    links: { screensUrl: withBase(base, SCREENS_INDEX_ROUTE), routes: { base, framePrefix: FRAME_ROUTE_PREFIX, screenPrefix: SCREEN_ROUTE_PREFIX } },
  };
  return `import { refreshScreenLinks, startDesignplaneClient } from ${JSON.stringify(fileImport(runtimeFile))};

if (typeof document !== "undefined") {
  void startDesignplaneClient(${JSON.stringify(options)});
  if (import.meta.hot) import.meta.hot.on(${JSON.stringify(SCREENS_EVENT)}, () => refreshScreenLinks());
}
`;
}

/** The module of the page around a plugin's page. It has no hot updates: Vite's client would come with them. */
export function placeModuleCode(placePageFile: string, base: string): string {
  return `import { startPlacePage } from ${JSON.stringify(fileImport(placePageFile))};

void startPlacePage(${JSON.stringify({ configUrl: withBase(base, PLUGIN_CONFIG_ROUTE) })});
`;
}

interface Project {
  readonly config: ProjectConfig;
  /** Project-relative, forward slashes. */
  readonly framesDirectory: string;
}

/** One dev server's state. A restart creates a new dev server, which gets its own. */
interface ServerState {
  readonly projectRoot: string;
  readonly link: DevServerLink;
  project: Promise<Project>;
  /** The last scan of the frames directory, kept while the watcher would report a change to it. */
  frames: Promise<Frame[]> | null;
  watching: boolean;
  closing: Promise<void> | null;
  lastProblem: string | null;
}

/**
 * The Designplane Vite plugin, for `vite dev` only. It serves each frame file of the project as a page
 * (`/__designplane/frame/<screen>/<name>`) that mounts the component with the project's setup and wrapper, each screen
 * as a page of all its frames in the layout's order (`/__designplane/screen/<screen>`), lists the
 * frames (`/__designplane/frames.json`), starts the tile runtime on the pages the Designplane canvas frames, connects
 * the dev server to the project's Designplane daemon and prints the canvas URL. It never serves `.designplane/`.
 * A build gets nothing from it.
 */
export function createDesignplanePlugin(options: DesignplanePluginOptions = {}, internals: PluginInternals = {}): Plugin {
  const extraOrigins = checkOrigins(options.origins ?? []);
  if (options.framesDirectory !== undefined) normaliseFramesDirectory(options.framesDirectory);
  const projectRootOf = (config: ResolvedConfig): string => resolve(config.root, options.projectRoot ?? ".");
  const servers = new Map<ResolvedConfig, ServerState>();
  /** The canvas URL last printed, so a reconnect to the same daemon prints nothing. */
  let announced: string | null = null;

  const loadProject = async (projectRoot: string, warn: (message: string) => void): Promise<Project> => {
    let config: ProjectConfig = {};
    try {
      config = await loadProjectConfig(projectRoot);
    } catch (error) {
      warn(`Designplane: ${error instanceof Error ? error.message : String(error)} Frames use the defaults until it is fixed.`);
    }
    return { config, framesDirectory: options.framesDirectory !== undefined ? normaliseFramesDirectory(options.framesDirectory) : resolveFramesDirectory(config) };
  };

  const stateOf = (config: ResolvedConfig): ServerState => {
    let state = servers.get(config);
    if (!state) {
      const projectRoot = projectRootOf(config);
      state = {
        projectRoot,
        link: internals.createLink?.(projectRoot) ?? new DaemonLink(projectRoot),
        project: loadProject(projectRoot, (message) => config.logger.warn(message, { timestamp: true })),
        frames: null,
        watching: false,
        closing: null,
        lastProblem: null,
      };
      servers.set(config, state);
    }
    return state;
  };

  const framesOf = (state: ServerState): Promise<Frame[]> => {
    if (state.frames) return state.frames;
    const scan = state.project.then((project) => discoverFrames(state.projectRoot, project.framesDirectory));
    if (!state.watching) return scan;
    state.frames = scan;
    // A scan that failed is tried again by the next request.
    scan.catch(() => {
      if (state.frames === scan) state.frames = null;
    });
    return scan;
  };

  /** The stored layout, or null: the file is optional, and one that cannot be read orders nothing. */
  const layoutOf = async (state: ServerState): Promise<LayoutFile | null> =>
    readLayout(state.projectRoot, (await state.project).framesDirectory).catch(() => null);

  /** Every screen with its frame ids in the order its whole page shows them. */
  const screensOf = async (state: ServerState): Promise<LayoutFile["screens"]> =>
    normaliseLayout(await layoutOf(state), await framesOf(state)).screens;

  const closeServer = (key: ResolvedConfig, state: ServerState): Promise<void> => {
    state.closing ??= state.link.close().finally(() => {
      if (servers.get(key) === state) servers.delete(key);
    });
    return state.closing;
  };

  /** Connects to the daemon, printing the canvas URL the first time and each problem once. */
  const connect = async (server: ViteDevServer, state: ServerState): Promise<DaemonAccess> => {
    const logger = server.config.logger;
    try {
      const access = await state.link.connect(devServerOrigins(server, extraOrigins));
      state.lastProblem = null;
      if (access.canvasUrl !== announced) {
        announced = access.canvasUrl;
        logger.info(`Designplane canvas: ${access.openUrl}`, { timestamp: true });
      }
      return access;
    } catch (error) {
      const problem = error instanceof CliMissingError ? CLI_HINT : error instanceof Error ? error.message : String(error);
      if (problem !== state.lastProblem) {
        state.lastProblem = problem;
        logger.warn(error instanceof CliMissingError ? `Designplane: ${problem}` : `Designplane: no canvas for this dev server: ${problem}`, { timestamp: true });
      }
      throw new Error(problem, { cause: error });
    }
  };

  return {
    name: "designplane",
    // Before Vite's resolver, which would resolve `@designplane/vite/client` to the package's empty module.
    enforce: "pre",
    apply: (_config, env) => env.command === "serve" && !env.isPreview,

    // Vite refuses to read `.designplane` by its resolved path too. A config that sets `server.fs.deny` keeps its
    // list, and this pattern is added to it; otherwise Vite's own denials are written out, as setting replaces them.
    // The frame files are also named as entries of Vite's dependency scan: see `scanEntries`.
    async config(user) {
      const deny = user.server?.fs?.deny ? [DATA_DENY_PATTERN] : [...VITE_DEFAULT_FS_DENY, DATA_DENY_PATTERN];
      const root = resolve(user.root ?? process.cwd());
      const projectRoot = resolve(root, options.projectRoot ?? ".");
      // A config that cannot be read is reported when the server starts; the scan uses the default directory.
      const { framesDirectory } = await loadProject(projectRoot, () => undefined);
      const entries = scanEntries(
        { entries: user.optimizeDeps?.entries, input: user.build?.rollupOptions?.input },
        frameFilesGlob(root, projectRoot, framesDirectory),
      );
      return { server: { fs: { deny } }, optimizeDeps: { entries } };
    },

    resolveId(source, _importer, resolveOptions) {
      if (source === CLIENT_ID || source === RESOLVED_CLIENT_ID) {
        // A server render gets the package's empty module: the runtime lives in the browser only.
        return resolveOptions?.ssr ? null : RESOLVED_CLIENT_ID;
      }
      if (source === PLACE_MODULE_ID || source === RESOLVED_PLACE_ID) return RESOLVED_PLACE_ID;
      if (frameIdOfModule(source) !== null || screenOfModule(source) !== null) return source.startsWith("\0") ? source : `\0${source}`;
      if (frameIdOfWrappedModule(source) !== null) return source;
      return null;
    },

    load: {
      // Ahead of every other loader, Vite's `?raw` and fallback file reads included, so none of them reads the data directory.
      order: "pre",
      async handler(id) {
        const config = this.environment.getTopLevelConfig();
        if (id === RESOLVED_CLIENT_ID) {
          if (RUNTIME_FILE === "") throw new Error("Designplane: the client runtime is missing from @designplane/vite; reinstall the package");
          return clientModuleCode(RUNTIME_FILE, config.base);
        }
        if (id === RESOLVED_PLACE_ID) {
          if (PLACE_PAGE_FILE === "") throw new Error("Designplane: the script for places is missing from @designplane/vite; reinstall the package");
          return placeModuleCode(PLACE_PAGE_FILE, config.base);
        }
        const frameId = frameIdOfModule(id) ?? frameIdOfWrappedModule(id);
        if (frameId !== null) {
          const state = stateOf(config);
          const frame = (await framesOf(state)).find((each) => each.id === frameId);
          if (!frame) throw new Error(`Designplane: no frame named ${frameId}`);
          const sources = frameSources(state.projectRoot, frame, (await state.project).config);
          if (id.startsWith(WRAPPED_MODULE_PREFIX)) {
            if (sources.wrapper === null) throw new Error(`Designplane: frame ${frameId} has no wrapper`);
            return wrappedFrameCode({ ...sources, wrapper: sources.wrapper });
          }
          return frameModuleCode(sources);
        }
        const screen = screenOfModule(id);
        if (screen !== null) {
          const state = stateOf(config);
          const frames = screenFrames(await layoutOf(state), await framesOf(state), screen);
          if (frames.length === 0) throw new Error(`Designplane: no screen named ${screen}`);
          const { config: projectConfig } = await state.project;
          return screenModuleCode(screen, frames.map((frame) => frameSources(state.projectRoot, frame, projectConfig)));
        }
        if (await isDataFile(id.split("?", 1)[0]!, dataDirectoryPath(projectRootOf(config)))) {
          throw new Error(`Designplane: ${id} is in .designplane, which the dev server does not serve`);
        }
        return null;
      },
    },

    transformIndexHtml(_html, context) {
      const { server } = context;
      if (!server) return [];
      // A frame's page and a screen's page load the client from their own modules.
      const pagePath = context.path.split(/[?#]/, 1)[0]!;
      if (matchFrameRoute(pagePath) !== null || matchScreenRoute(pagePath) !== null) return [];
      const tag: HtmlTagDescriptor = {
        tag: "script",
        attrs: { type: "module", src: withBase(server.config.base, CLIENT_URL) },
        injectTo: "body",
      };
      return [tag];
    },

    async configureServer(server) {
      // `server` follows a restart to the next dev server, so this one's config is kept here.
      const key = server.config;
      const state = stateOf(key);
      const { projectRoot } = state;
      server.httpServer?.once("close", () => void closeServer(key, state));

      // Ahead of every middleware Vite adds to serve files, so none of them can serve the data directory.
      server.middlewares.use(dataGuard({ root: key.root, base: key.base, publicDir: key.publicDir, dataDirectory: dataDirectoryPath(projectRoot) }));

      const project = await state.project;
      const framesRoot = normalizePath(join(projectRoot, project.framesDirectory));
      // Frame files are served like the project's other sources, also where a framework narrowed the allow list.
      const allow = key.server.fs.allow;
      if (!allow.some((directory) => isInside(directory, framesRoot))) allow.push(framesRoot);
      // Picture reads are already confined to the project, including its public directory.
      const pictureConfig = {
        ...key, server: { ...key.server, fs: { ...key.server.fs, allow: [...allow, normalizePath(await realpath(projectRoot))] } },
      };

      const forgetFrames = (): void => {
        state.frames = null;
        const graph = server.environments.client.moduleGraph;
        for (const module of graph.idToModuleMap.values()) {
          if (module.id?.startsWith(`\0${FRAME_MODULE_PREFIX}`) || module.id?.startsWith(WRAPPED_MODULE_PREFIX)) graph.invalidateModule(module);
        }
      };
      /** A screen's page is made again from the frames and the layout as they are now, and the open ones are told. */
      const announceScreens = (): void => {
        const { moduleGraph: graph, hot } = server.environments.client;
        for (const module of graph.idToModuleMap.values()) {
          if (module.id?.startsWith(`\0${SCREEN_MODULE_PREFIX}`)) graph.invalidateModule(module);
        }
        screensOf(state).then((screens) => {
          hot.send(SCREENS_EVENT, Object.fromEntries(screens.map(({ name, frames }) => [name, frames])));
        }).catch(() => undefined);
      };
      const layoutFile = `${framesRoot}/${LAYOUT_FILE_NAME}`;
      // Without a watcher (`server.watch: null`) every request scans the directory.
      state.watching = key.server.watch !== null;
      const configFiles = CONFIG_FILE_NAMES.map((name) => normalizePath(join(projectRoot, name)));
      server.watcher.add([framesRoot, ...configFiles]);
      server.watcher.on("all", (event, file) => {
        const path = normalizePath(file);
        // The frames directory, setup and wrapper are read once per dev server, so a changed config starts a new one.
        if (configFiles.includes(path) && event !== "addDir" && event !== "unlinkDir") return void server.restart();
        if (!isInside(framesRoot, path)) return;
        // The layout file orders the frames of a screen's page.
        if (path === layoutFile) return announceScreens();
        // A changed frame keeps its place in the list, but the warnings about its imports may differ.
        if (event === "change") state.frames = null;
        else if (event === "addDir" || event === "unlinkDir" || FRAME_FILE_PATTERN.test(path.split("/").at(-1)!)) {
          forgetFrames();
          announceScreens();
        }
      });

      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        const path = pathBelowBase(url, key.base);
        if (path === null) {
          const location = pageBelowBase(request.method, url, key.base);
          if (location === null) return next();
          response.writeHead(307, { Location: location });
          return void response.end();
        }

        if (path === PLUGIN_CONFIG_ROUTE) {
          const refusal = sameOriginRefusal(request, devServerOrigins(server, extraOrigins).origins, Boolean(key.server.https));
          if (refusal) return sendJson(response, refusal.status, { error: refusal.error });
          if (state.closing) return sendJson(response, 503, { error: "The dev server is closing" });
          connect(server, state).then((access) => {
            const body: PluginConfigResponse = { daemonUrl: access.daemonUrl, canvasUrl: access.canvasUrl };
            sendJson(response, 200, body);
          }, (error: Error) => sendJson(response, 503, { error: error.message }));
          return;
        }

        if (path === FRAMES_INDEX_ROUTE) {
          framesOf(state).then((frames) => sendJson(response, 200, { frames }), next);
          return;
        }

        if (path === SCREENS_INDEX_ROUTE) {
          screensOf(state).then((screens) => sendJson(response, 200, { screens: screens.map(({ name, path: appPath }) => ({ name, path: appPath ?? null })) }), next);
          return;
        }

        if (path.startsWith(PLACE_ROUTE_PREFIX) || path.startsWith(ASSET_ROUTE_PREFIX)) {
          const placeUrl = `${path}${url.slice(url.split(/[?#]/, 1)[0]!.length)}`;
          state.project.then(({ framesDirectory }) => servePlace(request, response, {
            project: { projectRoot, framesDirectory, canReadPicture: (real) => isFileLoadingAllowed(pictureConfig, normalizePath(real)) },
            url: placeUrl, withBase: (place) => withBase(key.base, place), fill: internals.fillPlace,
          })).catch(next);
          return;
        }

        const screenRoute = matchScreenRoute(path);
        if (screenRoute !== null) {
          screensOf(state).then(async (screens) => {
            const screen = screens.find(({ name }) => name === screenRoute.screen);
            if (!screen) return sendHtml(response, 404, screenNotFoundHtml(screenRoute.requested, screens, key.base));
            sendHtml(response, 200, await server.transformIndexHtml(path, screenPageHtml(screen.name), url));
          }).catch(next);
          return;
        }

        const route = matchFrameRoute(path);
        if (route === null) return next();
        framesOf(state).then(async (frames) => {
          const frame = frames.find((each) => each.id === route.id);
          if (!frame) return sendHtml(response, 404, frameNotFoundHtml(route.requested, frames, key.base));
          // As Vite's own HTML middleware calls it: the path below the base, and the URL as requested.
          sendHtml(response, 200, await server.transformIndexHtml(path, framePageHtml(frame), url));
        }).catch(next);
      });

      // Once the server listens and Vite knows its URLs, the daemon learns the origins and the canvas URL is printed.
      server.httpServer?.once("listening", () => {
        const deadline = Date.now() + URLS_WAIT_MS;
        const announce = (): void => {
          if (state.closing) return;
          if (!server.resolvedUrls && Date.now() < deadline) return void setTimeout(announce, 25);
          connect(server, state).catch(() => undefined);
        };
        announce();
      });
    },

    closeBundle: {
      order: "post",
      sequential: true,
      async handler() {
        // Middleware mode has no HTTP server to watch; Vite closes each environment's plugins when the server closes.
        const key = this.environment.getTopLevelConfig();
        const state = servers.get(key);
        if (state) await closeServer(key, state);
      },
    },
  };
}

