import { access, cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type OutgoingHttpHeaders, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLACE_ROUTE_PREFIX } from "@designplane/core";
import type { AgentAdapter } from "@devroll/harness";
import { addPlugin, checkPluginFolder, openFilePath, openFileUrl, readDaemonInfo } from "@designplane/core/node";
import { createServer, type Connect } from "vite";
import { startDesignplaneDaemon, type ScreenshotProvider } from "@designplane/cli/daemon";
// From the source: the package gives a project no way to serve a page past the check, and these tests need one.
import { DaemonLink } from "../../../vite/src/daemon.js";
import { createDesignplanePlugin } from "../../../vite/src/plugin.js";

const support = dirname(fileURLToPath(import.meta.url));
const repository = resolve(support, "../../../../..");

export interface LocalServer {
  readonly origin: string;
  /** The path of every request it got. */
  readonly requests: string[];
  close(): Promise<void>;
}

/** A plain server on a free loopback port that writes down what is asked of it. */
export async function localServer(answer: RequestListener): Promise<LocalServer> {
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    requests.push(request.url ?? "");
    answer(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

export interface OpenLocks {
  /** The browser rule of the plugin's page. */
  readonly rule?: boolean;
  /** The sandbox of the frame it is in. */
  readonly sandbox?: boolean;
  /** The browser rule of the page around it. */
  readonly outerRule?: boolean;
}

/** Sends the pages of places without the locks that are open. */
function leaveOut(open: OpenLocks, request: Connect.IncomingMessage, response: ServerResponse): void {
  if (!(request.originalUrl ?? request.url ?? "").includes(PLACE_ROUTE_PREFIX)) return;
  const inner = /[?&]inner=/.test(request.originalUrl ?? request.url ?? "");
  const writeHead = response.writeHead.bind(response) as (status: number, headers?: OutgoingHttpHeaders) => ServerResponse;
  const end = response.end.bind(response) as (body?: unknown) => ServerResponse;
  response.writeHead = ((status: number, headers: OutgoingHttpHeaders = {}) => {
    const sent = { ...headers };
    // The page can get shorter below.
    delete sent["content-length"];
    if (inner ? open.rule : open.outerRule) delete sent["content-security-policy"];
    return writeHead(status, sent);
  }) as typeof response.writeHead;
  response.end = ((body?: unknown) => end(!inner && open.sandbox && body !== undefined ? String(body).replace(/ sandbox="[^"]*"/, "") : body)) as typeof response.end;
}

export interface PlacesServer {
  readonly origin: string;
  /** The project's folder. */
  readonly root: string;
  /** The page every place gives while it is set, exactly as it is written here: no gap is filled, nothing is checked. */
  hostile: string | null;
  /** The locks that are open. The dev server itself leaves them out: a page a test puts in between is no local page to a browser. */
  open: OpenLocks;
  /** The path of every request the dev server got. */
  readonly requests: string[];
  /** The address that opens Designplane's own canvas, when it runs. */
  openUrl(): Promise<string>;
  close(): Promise<void>;
}

/**
 * The dev server of a project that has the made-up brands and the made-up plugin on. `canvasOrigin` is the one page
 * its places may answer; `null` runs Designplane's own daemon with its canvas. The list of plugins is in a home of its own, never the real one.
 */
export async function startPlaces(canvasOrigin: string | null, base = "/", adapters?: Record<string, AgentAdapter>, screenshots?: ScreenshotProvider, agentChat = adapters !== undefined): Promise<PlacesServer> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "designplane-e2e-places-")));
  // The daemon reads the agents of this home, never the real one.
  const before = { HOME: process.env.HOME, DESIGNPLANE_PROJECTS_FILE: process.env.DESIGNPLANE_PROJECTS_FILE };
  Object.assign(process.env, { HOME: join(folder, "home"), DESIGNPLANE_PROJECTS_FILE: join(folder, "home/designplane-projects.json") });
  const root = join(folder, "project");
  await mkdir(join(root, "src/design"), { recursive: true });
  if (agentChat) await writeFile(join(root, "designplane.config.json"), JSON.stringify({ agentChat }));
  await cp(join(support, "pebble-project/brand"), join(root, "brand"), { recursive: true });
  await cp(join(support, "pebble-project/assets.json"), join(root, "src/design/assets.json"));
  await addPlugin(await checkPluginFolder(join(support, "pebble")), root);

  const state: { hostile: string | null; open: OpenLocks; requests: string[] } = { hostile: null, open: {}, requests: [] };
  const { fillPlacePage } = await import("@designplane/core");
  const link = canvasOrigin === null ? new DaemonLink(root, { start: (projectRoot) => startDesignplaneDaemon({ projectRoot, ...(adapters && { adapters }), ...(screenshots && { screenshots }) }) }) : null;
  const noDaemon = { daemonUrl: canvasOrigin ?? "", canvasUrl: `${canvasOrigin}/`, openUrl: "", token: "never-sent", started: false };
  const vite = await createServer({
    root, base, configFile: false, logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, ws: false, watch: null, fs: { allow: [root, repository] } },
    optimizeDeps: { noDiscovery: true },
    plugins: [
      {
        // Before Designplane's own answer, which ends the request.
        name: "requests", enforce: "pre",
        configureServer: (server) => void server.middlewares.use((request, response, next) => {
          state.requests.push(request.originalUrl ?? request.url ?? "");
          leaveOut(state.open, request, response);
          next();
        }),
      },
      createDesignplanePlugin({}, {
        createLink: () => link ?? ({ connect: () => Promise.resolve(noDaemon), close: () => Promise.resolve() }),
        fillPlace: (request, readPicture) => (state.hostile === null ? fillPlacePage(request, readPicture) : Promise.resolve(state.hostile)),
      }),
    ],
  });
  await vite.listen();
  return Object.assign(state, {
    root,
    origin: `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`,
    async openUrl() {
      for (const start = Date.now(); Date.now() - start < 20_000; await new Promise((done) => setTimeout(done, 100))) {
        const info = await readDaemonInfo(root);
        // The daemon writes the file that opens the canvas right after the one that says it runs.
        if (info && await access(openFilePath(root)).then(() => true, () => false)) return openFileUrl(root);
      }
      throw new Error("Designplane's daemon did not start");
    },
    async close() {
      await vite.close();
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(folder, { recursive: true, force: true });
    },
  });
}
