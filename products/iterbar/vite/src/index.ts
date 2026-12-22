import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlTagDescriptor, Plugin, ResolvedConfig, ViteDevServer } from "vite";
import { checkUpdates, readAbout, type IterbarAbout } from "./about.js";
import { VariantsAnalysis, type ModuleGraph } from "./check/analysis.js";
import { reactCompiles, reactParse } from "./check/babel.js";
import { addOutput, buildOnce, checkScope, describeBuild, reportOf, workerProbe, type OutputFile } from "./check/usage.js";
import { checkControlsOption, controlsConfigStatement, type ControlsOption } from "./controls-config.js";
import { controlsWorkerPlugin, resolveControlsForBuild, resolveControlsForDev } from "./controls-strip.js";
import { DaemonLink } from "./daemon.js";
import { checkConfigRequest, CONFIG_PATH, sendJson, UPDATES_PATH, type BarConfigResponse } from "./endpoint.js";
import { checkExtraOrigins, devServerOrigins, originOf } from "./origins.js";
import {
  addReactSourcePlugin, sourceRoot, stampsSources, stampSvelteModule, svelteCompilerOf, type ReactBabelOptions, type SourceRoot,
} from "./source/index.js";
import { isLoadOfStore, STORE_DENY_PATTERN, storeGuard, type Store } from "./store.js";

export type { BarConfigResponse } from "./endpoint.js";
export type { ControlsOption, ControlsPresetOption, ControlsPresetStepOption } from "./controls-config.js";
export type { IterbarAbout, PackageUpdate, UpdatesResponse } from "./about.js";

export interface IterbarPluginOptions {
  /** The bare letter that toggles comment mode (defaults to `c`); an empty string disables this shortcut. */
  readonly commentShortcut?: string;
  /** Enable console, error, network and WebSocket evidence collection in the bar. Defaults to off. */
  readonly evidence?: boolean;
  /**
   * The project whose `.iterbar/` store the daemon serves; relative to Vite's root. Defaults to Vite's root. Use the
   * directory your coding agent runs `iterbar mcp` in, so both reach the same daemon.
   */
  readonly projectRoot?: string;
  /**
   * More origins the dev server's pages are opened from, such as a tunnel or a port-forwarded address, in addition
   * to the URLs Vite prints and `server.origin`.
   */
  readonly origins?: readonly string[];
  /**
   * The project's dev controls config: presets (named scenarios whose steps run controls in order), the order of
   * control groups, and the Dev sheet's shortcut. The controls themselves are registered in the page's code with
   * `@iterbar/controls`.
   */
  readonly controls?: ControlsOption;
}

/** What a page imports to show the bar where Vite does not serve the HTML (SvelteKit's `src/hooks.client.ts`). */
export const CLIENT_ID = "@iterbar/vite/client";
const RESOLVED_CLIENT_ID = "\0iterbar:client";
/**
 * The module that sets the project's dev controls config on the page. Each HTML page loads it at the top of its
 * `<head>`, so it runs before the app's entry module, and the client module imports it for pages Vite does not serve.
 */
export const CONTROLS_CONFIG_ID = "@iterbar/vite/controls-config";
const RESOLVED_CONTROLS_CONFIG_ID = "\0iterbar:controls-config";
/** Where Vite serves the resolved config module: `/@id/` and its id with the null byte written as `__x00__`. */
const CONTROLS_CONFIG_URL = `@id/${RESOLVED_CONTROLS_CONFIG_ID.replace("\0", "__x00__")}`;
const BAR_ID = "@iterbar/bar";
/** This file, so the bar resolves from the plugin's own dependencies rather than the app's. */
const PLUGIN_FILE = fileURLToPath(import.meta.url);
/** The plugin `vite-plugin-svelte` shares its API on, `compileSvelte` included, which its compile plugin calls. */
const SVELTE_CONFIG_PLUGIN = "vite-plugin-svelte:config";

/** The part of `vite-plugin-svelte`'s `compileSvelte` (6.x) the analysis reads: the module and the code it compiles. */
type CompileSvelte = (request: { readonly id: string }, code: string, ...rest: unknown[]) => unknown;

/**
 * Vite's own `server.fs.deny` (7.3.x), which a config that sets the option replaces rather than extends. Vite does not
 * export it; plugin.test.ts compares this copy with the defaults the installed Vite resolves.
 */
const VITE_DEFAULT_FS_DENY = [".env", ".env.*", "*.{crt,pem}", "**/.git/**"];

/** A path below Vite's `base`, which in dev is an absolute path (`/`, `/app/`). */
function withBase(base: string, path: string): string {
  if (!base.startsWith("/")) return `/${path}`;
  const directory = base.endsWith("/") ? base : `${base}/`;
  return directory + path;
}

/**
 * The client module's part that holds a full reload while the bar is busy. Vite 7 calls each `vite:beforeFullReload`
 * listener before it schedules the reload, and a listener that throws synchronously (a rejected promise does not count)
 * cancels it. Vite leaves that error as an unhandled rejection, so the page's own error handling and the bar's evidence
 * are kept from seeing this one error.
 *
 * The bar decides through its optional `holdReload(): boolean`: `true` says it is busy and has taken over the held
 * reload, which only the user starts from there. A bar without the method, any other answer, or a failure reloads.
 *
 * Once the bar holds a reload, one that was let go before must not happen either, wherever it has got to. While Vite's
 * timer still runs, the browser's `navigate` event asks the bar again as the reload starts and can cancel it. After
 * that, `window.stop()` ends the page load in flight. Nothing here guesses whether or when a reload will happen.
 */
function reloadHold(base: string): string {
  return `// A changed .html file reloads only the pages it serves; Vite's client makes the same check after its listeners.
function reloadsThisPage(path) {
  if (!path?.endsWith(".html") || path === "/index.html") return true;
  const page = decodeURI(location.pathname);
  const file = ${JSON.stringify(base)} + path.slice(1);
  return page === file || (page.endsWith("/") && page + "index.html" === file);
}

const held = new Error("[iterbar] The bar is busy, so it holds this reload");

function hideHeldReloads() {
  window.addEventListener("unhandledrejection", (event) => {
    if (event.reason !== held) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
}

// The delay of the timer Vite's client reloads on.
const VITE_RELOAD_MS = 20;

function holdReloads(hot, bar) {
  const navigation = window.navigation;
  let letGo = false; // Vite may still start a reload that was let go.
  let leaving = false; // A reload has started. It may have ended since: the page can cancel it, which costs one stop().
  let settling; // Set just after a hold, while a timer Vite started before it can still fire.

  function holds() {
    try {
      // A bar the page removed cannot offer the reload, and one without a dev server has none to hold.
      if (!bar.isConnected || !bar.devServer || bar.holdReload?.() !== true) return false;
    } catch (error) {
      console.warn("[iterbar] The bar could not hold a reload", error);
      return false;
    }
    if (leaving) window.stop();
    letGo = leaving = false;
    clearTimeout(settling);
    // Vite handles one message at a time, so its timer started before this equally long one and fires first.
    settling = setTimeout(() => { settling = undefined; }, VITE_RELOAD_MS);
    return true;
  }

  hot.on("vite:beforeFullReload", (payload) => {
    if (!reloadsThisPage(payload.path)) return;
    // A browser without the Navigation API cannot cancel the reload already let go, so the bar is not asked to hold.
    if (!navigation && letGo) return;
    if (holds()) throw held;
    letGo = true;
  });

  // Fires for a reload a script starts, not for the browser's own reload button.
  navigation?.addEventListener("navigate", (event) => {
    if (event.navigationType !== "reload") return;
    if (settling !== undefined || (letGo && holds())) {
      event.preventDefault();
      return;
    }
    letGo = false;
    leaving = true;
  });
}
`;
}

/**
 * The client module: mounts the bar once the dev server has answered with the daemon's URL and token. `project` is the
 * project's root folder: the bar keeps its place per project and fills it into "Use with your agent".
 */
function clientModule(
  base: string, configUrl: string, updatesUrl: string, project: string, commentShortcut: string | undefined, evidence: boolean | undefined,
  controls: boolean,
): string {
  const shortcutOption = commentShortcut === undefined ? "" : ` commentShortcut: ${JSON.stringify(commentShortcut)},`;
  const evidenceOption = evidence === undefined ? "" : ` evidence: ${evidence},`;
  return `${controls ? `import ${JSON.stringify(CONTROLS_CONFIG_ID)};\n` : ""}import { mountIterbarBar } from ${JSON.stringify(BAR_ID)};

async function readConfig() {
  try {
    const response = await fetch(${JSON.stringify(configUrl)}, { cache: "no-store", credentials: "same-origin" });
    const body = await response.json().catch(() => null);
    if (response.ok && typeof body?.daemonUrl === "string" && typeof body?.token === "string") return body;
    console.warn("[iterbar] The bar works without feedback: " + (body?.error ?? "HTTP " + response.status));
  } catch (error) {
    console.warn("[iterbar] The bar works without feedback: the dev server did not answer", error);
  }
  return { daemonUrl: null, token: null };
}

// What the bar's settings use: the installed versions, a fresh config (which starts the daemon again after a stop) and
// the update check, which asks the registry only when the user presses its button.
function devServer(about) {
  return {
    about: about ?? null,
    reconnect: readConfig,
    async checkUpdates() {
      const response = await fetch(${JSON.stringify(updatesUrl)}, { cache: "no-store", credentials: "same-origin" });
      const body = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body?.packages)) throw new Error(body?.error ?? "HTTP " + response.status);
      return body;
    },
  };
}

${reloadHold(base)}
if (typeof document !== "undefined") {
  // Before the config request, so listeners the page adds while it runs come after this one.
  if (import.meta.hot) hideHeldReloads();
  // Not awaited at the top level, so an app that imports this module never waits on it to start.
  void readConfig().then(({ daemonUrl, token, about }) => {
    const bar = mountIterbarBar({ daemonUrl, token, project: ${JSON.stringify(project)},${shortcutOption}${evidenceOption} devServer: devServer(about) });
    if (import.meta.hot) holdReloads(import.meta.hot, bar);
  });
}
`;
}

/** Origins set in the config rather than found by Vite: `server.origin` and the `origins` option. */
function configuredOrigins(server: ViteDevServer, extra: readonly string[]): string[] {
  const origin = server.config.server.origin ? originOf(server.config.server.origin) : null;
  return origin === null ? [...extra] : [origin, ...extra];
}

/** Origins of the dev server's pages as Vite currently knows them. */
function serverOrigins(server: ViteDevServer, extra: readonly string[]): string[] {
  const urls = [...(server.resolvedUrls?.local ?? []), ...(server.resolvedUrls?.network ?? [])];
  return devServerOrigins([...urls, ...configuredOrigins(server, extra)]);
}

/** One dev server's use of the daemon. A restart creates a new dev server, which gets its own. */
interface ServerState {
  readonly link: DaemonLink;
  closing: Promise<void> | null;
  lastProblem: string | null;
  lastDaemon: string | null;
}

/**
 * The Iterbar Vite plugin. In `vite dev` it shows the Iterbar bar on every page: it adds the bar's client module to
 * each HTML page Vite serves (`transformIndexHtml`), and resolves `@iterbar/vite/client` to that module for apps
 * that render their own HTML, such as SvelteKit. On the first page load it reuses the project's running daemon when
 * its `.iterbar/daemon.json` names the same project root, or starts one in the dev server's process, and registers
 * the dev server's origins with it. It never serves a `.iterbar/` store. It stamps each element of a project's React
 * and Svelte source files with `data-iterbar-src`, its source location. In `vite build` it only analyses: it warns
 * about each `Variants` slot that still has more than one variant (`iterbar check` fails on them), resolves
 * `@iterbar/controls` to its production module so no dev control is registered or bundled, and otherwise leaves the
 * bundle as it is, with no Iterbar runtime and no stamps. `vite preview` does not use it.
 */
export function iterbar(options: IterbarPluginOptions = {}): Plugin {
  const { commentShortcut, evidence } = options;
  if (commentShortcut !== undefined
    && (typeof commentShortcut !== "string" || (commentShortcut !== "" && !/^\p{L}$/u.test(commentShortcut)))) {
    throw new TypeError("Iterbar: commentShortcut must be a single letter or an empty string.");
  }
  if (evidence !== undefined && typeof evidence !== "boolean") {
    throw new TypeError("Iterbar: evidence must be a boolean.");
  }
  const extraOrigins = checkExtraOrigins(options.origins ?? []);
  const controls = options.controls === undefined ? null : checkControlsOption(options.controls);
  /**
   * Each resolved config's own store: the dev server it belongs to, and the plugin hooks its environments run, decide
   * by that one store, never by the store of a server that a restart made later.
   */
  const stores = new WeakMap<ResolvedConfig, Store>();
  const storeOf = (config: ResolvedConfig): Store => {
    const store = stores.get(config) ?? { path: resolve(config.root, options.projectRoot ?? ".", ".iterbar"), real: null };
    stores.set(config, store);
    return store;
  };
  /** Each resolved config's project root, which every source location is relative to. */
  const sourceRoots = new WeakMap<ResolvedConfig, SourceRoot>();
  const sourceRootOf = (config: ResolvedConfig): SourceRoot => {
    const root = sourceRoots.get(config) ?? sourceRoot(resolve(config.root, options.projectRoot ?? "."));
    sourceRoots.set(config, root);
    return root;
  };
  /**
   * Keyed by each dev server's resolved config. A plugin instance outlives a server restart with an inline config,
   * and Vite creates the new server before it closes the old one, so each close must release its own server's link.
   */
  const servers = new Map<ResolvedConfig, ServerState>();
  /** The installed versions and the CLI's path, read once. */
  let aboutCache: IterbarAbout | null = null;
  const about = (): IterbarAbout => (aboutCache ??= readAbout(PLUGIN_FILE));
  /** The build's analysis of Variants slots; see {@link VariantsAnalysis}. */
  const analysis = new VariantsAnalysis();
  /** The code `@vitejs/plugin-react` compiles, which the analysis parses before it joins the plugin's Babel pass. */
  const reactCode = reactCompiles((id) => analysis.reactFailed(id));
  const building = (config: ResolvedConfig): boolean => config.command === "build";
  /**
   * Makes the analysis read each Svelte component a build compiles in the code `vite-plugin-svelte` passes to the Svelte
   * compiler, after every preprocessor and earlier transform. Its config plugin sets `compileSvelte` in an early
   * (`order: "pre"`) `configResolved`, and its compile plugin, which comes after this `enforce: "pre"` plugin, reads it
   * in its own. Without that API no component is read, and each one that imports `@iterbar/svelte` fails closed.
   */
  const readSvelteCompiles = (config: ResolvedConfig): void => {
    for (const plugin of config.plugins) {
      const api = plugin.name === SVELTE_CONFIG_PLUGIN ? plugin.api as { compileSvelte?: unknown } | undefined : undefined;
      if (!api || typeof api.compileSvelte !== "function") continue;
      const compile = api.compileSvelte as CompileSvelte;
      const read: CompileSvelte = (request, code, ...rest) => {
        analysis.svelteComponent(code, request.id, sourceRootOf(config), svelteCompilerOf(config.root));
        return compile(request, code, ...rest);
      };
      api.compileSvelte = read;
    }
  };

  // Every close path of a server waits for the same shutdown: Vite exits the process once the awaited ones resolve.
  // The state stays findable until the shutdown ends, so a close path that comes second still waits for it.
  const closeServer = (key: ResolvedConfig, state: ServerState): Promise<void> => {
    state.closing ??= state.link.close().finally(() => {
      if (servers.get(key) === state) servers.delete(key);
    });
    return state.closing;
  };

  return {
    name: "iterbar",
    // Before Vite's resolver, which would resolve `@iterbar/vite/client` to the package's empty module.
    enforce: "pre",
    apply: (_config, env) => !env.isPreview,

    api: {
      /**
       * `@vitejs/plugin-react` calls this for each module it compiles with Babel. In dev it adds the Babel plugin that
       * stamps JSX host elements with their source location; in a build, the analysis for a module that names
       * `@iterbar/react` and whose code, as the plugin compiles it, the plugin's Babel parser accepts. A pass it joined
       * that fails anyway (a later hook changed the parser options) runs again without it (`reactCompiles`).
       */
      reactBabel(babel: ReactBabelOptions, context: { id: string }, config: ResolvedConfig) {
        if (building(config)) {
          if (analysis.reactBabel(babel, context.id, reactCode.codeOf(context.id), reactParse(config.root))) reactCode.join(context.id);
          return;
        }
        if (!stampsSources(config)) return;
        addReactSourcePlugin(babel, context.id, sourceRootOf(config));
      },
    },

    // Vite refuses to read the store by its resolved path too; Vite's own denials stay. A config that sets
    // `server.fs.deny` keeps its list, and this pattern is added to it.
    config(user, env) {
      // A build that a build of a running `iterbar check` starts with its own config (SvelteKit's client build) gets
      // the check's worker probe, as the check's own builds do, so its workers are matched to its output.
      // Every build also resolves `@iterbar/controls` to its production module in its workers, which run only the
      // worker plugins.
      if (env.command === "build") {
        const probe = checkScope() ? [workerProbe] : [];
        return { worker: { plugins: () => [controlsWorkerPlugin(), ...probe] } };
      }
      const deny = user.server?.fs?.deny ? [STORE_DENY_PATTERN] : [...VITE_DEFAULT_FS_DENY, STORE_DENY_PATTERN];
      return { server: { fs: { deny } } };
    },

    configResolved(resolved) {
      storeOf(resolved);
      if (!building(resolved)) return;
      // A build that a build of a running `iterbar check` starts with its own config (SvelteKit's client build) builds
      // once: it is the check's, and must report its analysis and output before the check's build returns.
      if (checkScope() && !resolved.isWorker) buildOnce(resolved);
      reactCode.watch(resolved.plugins);
      readSvelteCompiles(resolved);
    },

    resolveId(source, importer, resolveOptions) {
      // A build resolves the client import to the package's empty module, the bar to nothing of the plugin's, and
      // `@iterbar/controls` to its production module, which registers nothing.
      if (building(this.environment.getTopLevelConfig())) return resolveControlsForBuild(this, source, importer, resolveOptions);
      if (source === CLIENT_ID || source === RESOLVED_CLIENT_ID) {
        // A server render gets the package's empty module: the bar lives in the browser only.
        return resolveOptions?.ssr ? null : RESOLVED_CLIENT_ID;
      }
      if (source === CONTROLS_CONFIG_ID || source === RESOLVED_CONTROLS_CONFIG_ID) {
        return resolveOptions?.ssr ? null : RESOLVED_CONTROLS_CONFIG_ID;
      }
      if (source === BAR_ID && importer === RESOLVED_CLIENT_ID) {
        return this.resolve(source, PLUGIN_FILE, { ...resolveOptions, skipSelf: true });
      }
      // `vite dev` keeps the registry even where the resolve conditions would select the production module.
      return resolveControlsForDev(this, source, importer, resolveOptions);
    },

    load: {
      // Ahead of every other loader, Vite's `?raw` and fallback file reads included, so none of them reads the store.
      order: "pre",
      async handler(id) {
        const config = this.environment.getTopLevelConfig();
        if (building(config)) return null;
        if (id === RESOLVED_CONTROLS_CONFIG_ID) {
          // The project's dev controls config, which @iterbar/controls reads for presets, group order and the shortcut.
          return controls ? controlsConfigStatement(controls) : "export {};\n";
        }
        if (id === RESOLVED_CLIENT_ID) {
          return clientModule(
            config.base, withBase(config.base, CONFIG_PATH), withBase(config.base, UPDATES_PATH),
            resolve(config.root, options.projectRoot ?? "."), commentShortcut, evidence, controls !== null,
          );
        }
        if (await isLoadOfStore(id, { publicDir: config.publicDir, store: storeOf(config) })) {
          throw new Error(`Iterbar: ${id} is in an Iterbar store, which the dev server does not serve`);
        }
        return null;
      },
    },

    // Ahead of `vite-plugin-svelte`'s preprocessors and compiler, so each stamp names the component as written, and
    // ahead of `@vitejs/plugin-react`'s Babel pass, which the analysis joins for the modules it marks here. A build's
    // analysis reads every module of the project (any type, with a query or outside the root), not third-party ones.
    transform: {
      order: "pre",
      filter: { id: { exclude: /[\\/]node_modules[\\/]/ } },
      handler(code, id) {
        const config = this.environment.getTopLevelConfig();
        if (building(config)) {
          analysis.transform(code, id, sourceRootOf(config), () => svelteCompilerOf(config.root));
          return null;
        }
        if (!id.endsWith(".svelte") || !stampsSources(config)) return null;
        return stampSvelteModule(code, id, sourceRootOf(config), config.root);
      },
    },

    transformIndexHtml(_html, { server }) {
      if (!server) return [];
      const tag: HtmlTagDescriptor = {
        tag: "script",
        attrs: { type: "module", src: withBase(server.config.base, `@id/${CLIENT_ID}`) },
        injectTo: "body",
      };
      if (!controls) return [tag];
      // First in <head>: module scripts run in document order, so the config is set before the app's entry runs.
      const config: HtmlTagDescriptor = {
        tag: "script",
        // The URL Vite rewrites the client module's import of the config to, so the page loads and runs it once.
        attrs: { type: "module", src: withBase(server.config.base, CONTROLS_CONFIG_URL) },
        injectTo: "head-prepend",
      };
      return [config, tag];
    },

    configureServer(server) {
      // `server` follows a restart to the next dev server, so this one's config and HTTP server are kept here.
      const key = server.config;
      const state: ServerState = {
        link: new DaemonLink(resolve(key.root, options.projectRoot ?? ".")),
        closing: null,
        lastProblem: null,
        lastDaemon: null,
      };
      servers.set(key, state);
      server.httpServer?.once("close", () => void closeServer(key, state));
      const configPath = withBase(key.base, CONFIG_PATH);
      const logger = key.logger;

      // Ahead of every middleware Vite adds to serve files, so none of them can serve the store.
      server.middlewares.use(storeGuard({ root: key.root, base: key.base, publicDir: key.publicDir, alias: key.resolve.alias, store: storeOf(key) }));
      // The update check: the dev server asks the npm registry, only when the bar's settings ask it to.
      const updatesPath = withBase(key.base, UPDATES_PATH);
      server.middlewares.use((request, response, next) => {
        if ((request.url ?? "").split("?")[0] !== updatesPath) return next();
        const check = checkConfigRequest(request, {
          https: Boolean(key.server.https),
          allowedOrigins: serverOrigins(server, extraOrigins),
          configuredOrigins: configuredOrigins(server, extraOrigins),
        });
        if (!check.allowed) return sendJson(response, check.status, { error: check.error }, check.headers);
        checkUpdates(about()).then((body) => sendJson(response, 200, body), (error: unknown) => {
          sendJson(response, 502, { error: error instanceof Error ? error.message : String(error) });
        });
      });
      server.middlewares.use((request, response, next) => {
        if ((request.url ?? "").split("?")[0] !== configPath) return next();
        const origins = serverOrigins(server, extraOrigins);
        const check = checkConfigRequest(request, {
          https: Boolean(key.server.https),
          allowedOrigins: origins,
          configuredOrigins: configuredOrigins(server, extraOrigins),
        });
        if (!check.allowed) return sendJson(response, check.status, { error: check.error }, check.headers);
        if (state.closing) return sendJson(response, 503, { error: "The dev server is closing" });
        state.link.connect(origins).then((access) => {
          const described = `${access.daemonUrl} (${access.started ? "started in this process" : "already running"})`;
          if (described !== state.lastDaemon) {
            state.lastDaemon = described;
            state.lastProblem = null;
            logger.info(`Iterbar daemon: ${described}`, { timestamp: true });
          }
          const body: BarConfigResponse = { daemonUrl: access.daemonUrl, token: access.token, about: about() };
          sendJson(response, 200, body);
        }, (error: unknown) => {
          const problem = error instanceof Error ? error.message : String(error);
          if (problem !== state.lastProblem) {
            state.lastProblem = problem;
            state.lastDaemon = null;
            logger.warn(`Iterbar: no daemon for the bar: ${problem}`, { timestamp: true });
          }
          sendJson(response, 503, { error: problem });
        });
      });
    },

    buildStart() {
      const config = this.environment.getTopLevelConfig();
      const scope = building(config) ? checkScope() : null;
      if (scope) reportOf(scope, this.environment, () => describeBuild(this.environment));
    },

    async buildEnd(error) {
      const config = this.environment.getTopLevelConfig();
      if (!building(config)) return;
      // A build that failed before its graph was complete has no analysis: the modules Babel had yet to compile are
      // not unreadable usages.
      if (error) {
        analysis.abort();
        return;
      }
      const graph: ModuleGraph = {
        ids: this.getModuleIds(),
        importsOf: (id) => {
          const info = this.getModuleInfo(id);
          return info ? [...info.importedIds, ...info.dynamicallyImportedIds] : [];
        },
        astOf: (id) => this.getModuleInfo(id)?.ast ?? null,
        codeOf: (id) => this.getModuleInfo(id)?.code ?? null,
        isExternal: (id) => this.getModuleInfo(id)?.isExternal ?? false,
        resolve: async (source, importer) => (await this.resolve(source, importer))?.id ?? null,
        builtins: this.environment.config.resolve.builtins,
      };
      // A build of a running `iterbar check` reports its usages there, and the check keeps those its output has. Any
      // other build warns.
      const scope = checkScope();
      const usages = await analysis.finish(sourceRootOf(config), graph, scope ? null : (message) => this.warn(message), this.environment.name);
      if (scope) reportOf(scope, this.environment, () => describeBuild(this.environment)).usages = usages;
    },

    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const scope = building(this.environment.getTopLevelConfig()) ? checkScope() : null;
        if (scope) addOutput(reportOf(scope, this.environment, () => describeBuild(this.environment)), Object.values(bundle) as OutputFile[]);
      },
    },

    closeBundle: {
      // After every other close hook has finished (Rollup runs them in parallel otherwise): a build a check build
      // started is done only once its last hook ran.
      order: "post",
      sequential: true,
      async handler() {
        const key = this.environment.getTopLevelConfig();
        const scope = building(key) ? checkScope() : null;
        if (scope) reportOf(scope, this.environment, () => describeBuild(this.environment)).done = true;
        // Middleware mode has no HTTP server to watch; Vite closes each environment's plugins when the server closes.
        const state = servers.get(key);
        if (state) await closeServer(key, state);
      },
    },
  };
}

export default iterbar;
