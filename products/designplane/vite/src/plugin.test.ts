import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, normalizePath, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { CliMissingError, type DaemonAccess, type Registration } from "./daemon.js";
import { designplane } from "./index.js";
import { clientModuleCode, createDesignplanePlugin, type DesignplanePluginOptions, type DevServerLink } from "./plugin.js";

const ACCESS: DaemonAccess = { daemonUrl: "http://127.0.0.1:4100", token: "fake-token-never-sent", canvasUrl: "http://127.0.0.1:4100/", openUrl: "file:///shop/.designplane/open.html", started: false };

interface Project {
  readonly root: string;
  readonly origin: string;
  readonly vite: ViteDevServer;
  readonly connect: Mock<(registration: Registration) => Promise<DaemonAccess>>;
  readonly logs: string[];
  /** One request; a redirect is not followed, and `location` is where it points. */
  get(path: string, headers?: Record<string, string>): Promise<{ status: number; type: string; body: string; location: string | null }>;
}

let cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

/** A project on disk with a dev server in middleware mode behind a plain HTTP server, and a link that starts no daemon. */
async function project(
  files: Record<string, string>, options: DesignplanePluginOptions = {}, server: { base?: string; allow?: string[] } = {},
): Promise<Project> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "designplane-vite-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }

  const current: { handle?: (request: IncomingMessage, response: ServerResponse) => void } = {};
  const http = createHttpServer((request, response) => current.handle!(request, response));
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => {
    http.close(done);
    http.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const connect = vi.fn<(registration: Registration) => Promise<DaemonAccess>>(async () => ACCESS);
  const link: DevServerLink = { connect, close: async () => undefined };
  const logs: string[] = [];
  const vite = await createServer({
    root,
    base: server.base ?? "/",
    configFile: false,
    appType: "custom",
    customLogger: {
      info: (message) => logs.push(message), warn: (message) => logs.push(message), warnOnce: (message) => logs.push(message),
      error: (message) => logs.push(message), clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false,
    },
    server: {
      middlewareMode: true, ws: false, preTransformRequests: false,
      ...(server.allow ? { fs: { allow: server.allow.map((path) => join(root, path)) } } : {}),
    },
    plugins: [createDesignplanePlugin({ origins: [origin], ...options }, { createLink: () => link })],
  });
  cleanups.push(() => vite.close());
  current.handle = vite.middlewares;

  const get: Project["get"] = (path, headers = {}) => new Promise((done, failed) => {
    const sent = httpRequest(`${origin}${path}`, { headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done({
        status: response.statusCode ?? 0, type: response.headers["content-type"] ?? "", body: Buffer.concat(chunks).toString(), location: response.headers.location ?? null,
      }));
    });
    sent.on("error", failed);
    sent.end();
  });
  return { root, origin, vite, connect, logs, get };
}

const FRAMES = {
  "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n",
  "src/design/card.frame.tsx": "export default function Card() { return null; }\n",
  "src/design/landing/notes.md": "Not a frame.\n",
  "src/app.css": "body { margin: 0; }\n",
};

const loadModule = async (vite: ViteDevServer, id: string): Promise<string> => {
  const loaded = await vite.environments.client.pluginContainer.load(id);
  return typeof loaded === "string" ? loaded : loaded!.code;
};

describe("designplane()", () => {
  it("is a dev-server plugin", () => {
    const plugin = designplane();
    expect(plugin.name).toBe("designplane");
    const apply = plugin.apply as (config: object, env: { command: string; mode: string; isPreview?: boolean }) => boolean;
    expect(apply({}, { command: "serve", mode: "development" })).toBe(true);
    expect(apply({}, { command: "build", mode: "production" })).toBe(false);
    expect(apply({}, { command: "serve", mode: "production", isPreview: true })).toBe(false);
  });

  it("checks its options when the config loads", () => {
    expect(() => designplane({ origins: ["localhost:5173"] })).toThrow(TypeError);
    expect(() => designplane({ framesDirectory: "../outside" })).toThrow(/framesDirectory/);
    expect(() => designplane({ framesDirectory: ".designplane/frames" })).toThrow(/framesDirectory/);
  });

  it("lists the project's frames", async () => {
    const { get } = await project(FRAMES);
    const response = await get("/__designplane/frames.json");
    expect(response).toMatchObject({ status: 200, type: "application/json; charset=utf-8" });
    expect((JSON.parse(response.body) as { frames: object[] }).frames).toEqual([
      { id: "_/card", screen: "_", name: "card", framework: "react", filePath: "src/design/card.frame.tsx", urlPath: "/__designplane/frame/_/card", warnings: [] },
      {
        id: "landing/hero", screen: "landing", name: "hero", framework: "svelte", filePath: "src/design/landing/hero.frame.svelte",
        urlPath: "/__designplane/frame/landing/hero", warnings: [],
      },
    ]);
  });

  it("lists a frame written while the server runs", async () => {
    const { root, vite, get } = await project(FRAMES);
    expect((await get("/__designplane/frames.json")).body).not.toContain('"pricing/table"');
    const file = join(root, "src/design/pricing/table.frame.svelte");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "<table></table>\n");
    // As the watcher reports it; the test does not wait on the file system's own notification.
    vite.watcher.emit("all", "add", file);
    expect((await get("/__designplane/frames.json")).body).toContain('"pricing/table"');
    // A file that is not a frame leaves the list as it is.
    vite.watcher.emit("all", "add", join(root, "src/design/pricing/notes.md"));
    expect((await get("/__designplane/frames.json")).body).toContain('"pricing/table"');
  });

  it("takes the frames directory, setup and wrapper from designplane.config.json", async () => {
    const { vite, root, get } = await project({
      "designplane.config.json": JSON.stringify({ framesDirectory: "frames", setup: ["src/app.css"], wrapper: "frames/Wrapper.svelte" }),
      "frames/landing/hero.frame.svelte": "<h1>Hero</h1>\n",
      "frames/card.frame.tsx": "export default function Card() { return null; }\n",
      "frames/Wrapper.svelte": "<script>let { children } = $props();</script>{@render children()}\n",
      "src/app.css": "body { margin: 0; }\n",
      "src/design/ignored.frame.svelte": "<p>Not in the frames directory.</p>\n",
    });
    const ids = (JSON.parse((await get("/__designplane/frames.json")).body) as { frames: { id: string }[] }).frames.map((frame) => frame.id);
    expect(ids).toEqual(["_/card", "landing/hero"]);

    const file = (path: string): string => `/@fs${normalizePath(join(root, path))}`;
    expect(await loadModule(vite, "\0virtual:designplane/frame/landing/hero")).toBe(`import "${file("src/app.css")}";
import { mount } from "svelte";
import Frame from "virtual:designplane/wrapped/landing/hero.svelte";

mount(Frame, { target: document.getElementById("designplane-frame") });

import "@designplane/vite/client";
`);
    expect(await loadModule(vite, "virtual:designplane/wrapped/landing/hero.svelte")).toBe(`<script>
  import Wrapper from "${file("frames/Wrapper.svelte")}";
  import Frame from "${file("frames/landing/hero.frame.svelte")}";
</script>

<Wrapper><Frame /></Wrapper>
`);
    // The Svelte wrapper does not wrap a React frame.
    const card = await loadModule(vite, "\0virtual:designplane/frame/_/card");
    expect(card).toContain(`import Frame from "${file("frames/card.frame.tsx")}";`);
    expect(card).toContain("render(createElement(Frame));");
  });

  it("lets the plugin's framesDirectory option win over the config's", async () => {
    const { get } = await project({
      "designplane.config.json": JSON.stringify({ framesDirectory: "frames" }),
      "frames/a.frame.svelte": "<p>a</p>\n",
      "other/b.frame.svelte": "<p>b</p>\n",
    }, { framesDirectory: "other" });
    expect((await get("/__designplane/frames.json")).body).toContain('"_/b"');
  });

  it("uses the defaults and says why when the config is not valid", async () => {
    const { get, logs } = await project({ ...FRAMES, "designplane.config.json": JSON.stringify({ setup: "src/app.css" }) });
    expect((await get("/__designplane/frames.json")).body).toContain('"landing/hero"');
    expect(logs.join("\n")).toMatch(/Designplane: designplane\.config\.json is not a valid Designplane config/);
  });

  it("resolves the frame and client modules it serves", async () => {
    const { vite } = await project(FRAMES);
    const container = vite.environments.client.pluginContainer;
    expect((await container.resolveId("virtual:designplane/frame/landing/hero"))?.id).toBe("\0virtual:designplane/frame/landing/hero");
    expect((await container.resolveId("virtual:designplane/wrapped/landing/hero.svelte"))?.id).toBe("virtual:designplane/wrapped/landing/hero.svelte");
    expect((await container.resolveId("@designplane/vite/client"))?.id).toBe("\0designplane:client");
    await expect(loadModule(vite, "\0virtual:designplane/frame/landing/missing")).rejects.toThrow(/no frame named landing\/missing/);
    await expect(loadModule(vite, "virtual:designplane/wrapped/landing/hero.svelte")).rejects.toThrow(/has no wrapper/);
  });

  it("serves a frame as a page that Vite's HTML transforms ran on", async () => {
    const { get } = await project(FRAMES);
    const response = await get("/__designplane/frame/landing/hero?iterbar=hero:a&designplane=1");
    expect(response).toMatchObject({ status: 200, type: "text/html; charset=utf-8" });
    expect(response.body).toContain('<div id="designplane-frame"></div>');
    expect(response.body).toContain('src="/@id/virtual:designplane/frame/landing/hero"');
    expect(response.body).toContain("/@vite/client");
    // The frame's own module imports the client, so the page does not load it a second time.
    expect(response.body).not.toContain("designplane:client");
  });

  it("serves a screen as a page of its frames in the layout's order, then the unlisted ones", async () => {
    const { get, vite } = await project({
      ...FRAMES,
      "src/design/landing/nav.frame.svelte": "<nav></nav>\n",
      "src/design/landing/cta.frame.tsx": "export default function Cta() { return null; }\n",
      "src/design/designplane.json": JSON.stringify({ schemaVersion: 1, widths: [390], screens: [{ name: "landing", frames: ["landing/nav", "landing/hero"] }], routes: [], tiles: {} }),
      "designplane.config.json": JSON.stringify({ setup: ["src/app.css"] }),
    });
    const response = await get("/__designplane/screen/landing?iterbar=hero:a");
    expect(response).toMatchObject({ status: 200, type: "text/html; charset=utf-8" });
    expect(response.body).toContain('<div id="designplane-frame"></div>');
    expect(response.body).toContain('src="/@id/virtual:designplane/screen/landing"');
    expect(response.body).not.toContain("designplane:client");

    expect((await vite.environments.client.pluginContainer.resolveId("virtual:designplane/screen/landing"))?.id).toBe("\0virtual:designplane/screen/landing");
    const code = await loadModule(vite, "\0virtual:designplane/screen/landing");
    expect(code.match(/part\("[^"]+"\)/g)).toEqual(['part("landing/nav")', 'part("landing/hero")', 'part("landing/cta")']);
    expect(code.match(/^import "[^"]*app\.css";$/gm)).toHaveLength(1);
    expect(code).toContain("createRoot(");
    expect(code).toContain("mount(Frame0");
    await expect(loadModule(vite, "\0virtual:designplane/screen/missing")).rejects.toThrow(/no screen named missing/);
  });

  it("makes a screen's page again and tells the open pages when the layout or the frames change", async () => {
    const { root, vite, get } = await project({ ...FRAMES, "src/design/landing/nav.frame.svelte": "<nav></nav>\n" });
    const send = vi.spyOn(vite.environments.client.hot, "send");
    const sent = () => vi.waitFor(() => {
      expect(send).toHaveBeenCalled();
      return send.mock.calls.at(-1) as unknown as [string, Record<string, string[]>];
    });
    const order = async () => (await loadModule(vite, "\0virtual:designplane/screen/landing")).match(/part\("[^"]+"\)/g);
    expect(await order()).toEqual(['part("landing/hero")', 'part("landing/nav")']);

    const layout = join(root, "src/design/designplane.json");
    await writeFile(layout, JSON.stringify({ schemaVersion: 1, widths: [390], screens: [{ name: "landing", frames: ["landing/nav", "landing/hero"] }], routes: [], tiles: {} }));
    vite.watcher.emit("all", "add", layout);
    expect(await sent()).toEqual(["designplane:screens", { _: ["_/card"], landing: ["landing/nav", "landing/hero"] }]);
    expect(await order()).toEqual(['part("landing/nav")', 'part("landing/hero")']);

    send.mockClear();
    await rm(join(root, "src/design/landing/nav.frame.svelte"));
    vite.watcher.emit("all", "unlink", join(root, "src/design/landing/nav.frame.svelte"));
    expect(await sent()).toEqual(["designplane:screens", { _: ["_/card"], landing: ["landing/hero"] }]);
    expect(await order()).toEqual(['part("landing/hero")']);

    // A layout that cannot be read orders nothing: the frames are shown by id.
    await writeFile(layout, "{ nope");
    vite.watcher.emit("all", "change", layout);
    expect((await get("/__designplane/screen/landing")).status).toBe(200);
  });

  it("answers an unknown screen with a page that lists the screens there are", async () => {
    const { get } = await project(FRAMES, {}, { base: "/app/" });
    for (const path of ["/app/__designplane/screen/missing", "/app/__designplane/screen/Not%20A%20Screen", "/app/__designplane/screen/landing/hero"]) {
      const response = await get(path);
      expect(response, path).toMatchObject({ status: 404, type: "text/html; charset=utf-8" });
      expect(response.body).toContain('<a href="/app/__designplane/screen/landing">landing</a>');
    }
    expect((await get("/app/__designplane/screen/%3Cscript%3E")).body).toContain("&lt;script&gt;");
  });

  it("adds the client to the pages Vite serves, below the base", async () => {
    const { vite } = await project(FRAMES, {}, { base: "/app/" });
    const html = await vite.transformIndexHtml("/index.html", "<!doctype html><html><head></head><body></body></html>");
    expect(html).toContain('<script type="module" src="/app/@id/__x00__designplane:client"></script>');
    const client = await loadModule(vite, "\0designplane:client");
    expect(client).toMatch(/^import \{ refreshScreenLinks, startDesignplaneClient \} from "\/@fs\/.*\/runtime\.(ts|js)";$/m);
    expect(client).toContain('"configUrl":"/app/__designplane/config"');
    expect(client).toContain('"links":{"screensUrl":"/app/__designplane/screens.json","routes":{"base":"/app/","framePrefix":"/__designplane/frame/","screenPrefix":"/__designplane/screen/"}}');
    expect(clientModuleCode("/pkg/dist/runtime.js", "/")).toBe(`import { refreshScreenLinks, startDesignplaneClient } from "/@fs/pkg/dist/runtime.js";

if (typeof document !== "undefined") {
  void startDesignplaneClient({"configUrl":"/__designplane/config","links":{"screensUrl":"/__designplane/screens.json","routes":{"base":"/","framePrefix":"/__designplane/frame/","screenPrefix":"/__designplane/screen/"}}});
  if (import.meta.hot) import.meta.hot.on("designplane:screens", () => refreshScreenLinks());
}
`);
  });

  it("lists every screen with the path its layout entry gives it", async () => {
    const { root, get } = await project(FRAMES, {}, { base: "/app/" });
    expect(JSON.parse((await get("/app/__designplane/screens.json")).body)).toEqual({ screens: [{ name: "_", path: null }, { name: "landing", path: null }] });
    const screens = [{ name: "landing", path: "/pricing/", frames: ["landing/hero"] }, { name: "_", frames: [] }];
    await writeFile(join(root, "src/design/designplane.json"), JSON.stringify({ schemaVersion: 1, widths: [390], screens, routes: [], tiles: {} }));
    expect(JSON.parse((await get("/app/__designplane/screens.json")).body)).toEqual({ screens: [{ name: "landing", path: "/pricing" }, { name: "_", path: null }] });
    // Two screens cannot share a path: such a layout is not read, and no screen has one.
    screens[1] = { name: "_", path: "/pricing", frames: [] };
    await writeFile(join(root, "src/design/designplane.json"), JSON.stringify({ schemaVersion: 1, widths: [390], screens, routes: [], tiles: {} }));
    expect(JSON.parse((await get("/app/__designplane/screens.json")).body)).toEqual({ screens: [{ name: "_", path: null }, { name: "landing", path: null }] });
  });

  it("serves its routes below the base only", async () => {
    const { get } = await project(FRAMES, {}, { base: "/app/" });
    expect(await get("/app/__designplane/frames.json")).toMatchObject({ status: 200 });
    expect((await get("/app/__designplane/frame/landing/hero")).body).toContain('src="/app/@id/virtual:designplane/frame/landing/hero"');
    expect((await get("/__designplane/frames.json")).type).not.toContain("application/json");
  });

  it("sends a frame or screen addressed from the server's root on to its page below the base", async () => {
    // The daemon gives the canvas, the screenshots and the CLI a frame's path without the base.
    const { get } = await project(FRAMES, {}, { base: "/app/" });
    const frame = await get("/__designplane/frame/landing/hero?hero=b&dp-tile=1");
    expect([frame.status, frame.location]).toEqual([307, "/app/__designplane/frame/landing/hero?hero=b&dp-tile=1"]);
    expect((await get(frame.location!)).body).toContain('src="/app/@id/virtual:designplane/frame/landing/hero"');
    const screen = await get("/__designplane/screen/landing");
    expect([screen.status, screen.location]).toEqual([307, "/app/__designplane/screen/landing"]);
    expect((await get(screen.location!)).status).toBe(200);
    // An unknown frame gets the page that lists the known ones, with links that work.
    const unknown = await get("/__designplane/frame/landing/nope");
    expect((await get(unknown.location!)).status).toBe(404);
    // Nothing else outside the base is answered here, and nothing is sent on without a base to send it to.
    expect((await get("/__designplane/config")).location).toBeNull();
    expect((await get("/other/__designplane/frame/landing/hero")).location).toBeNull();
    const atRoot = await project(FRAMES);
    expect(await atRoot.get("/__designplane/frame/landing/hero")).toMatchObject({ status: 200, location: null });
  });

  it("answers an unknown frame with a page that lists the known ones", async () => {
    const { get } = await project(FRAMES);
    for (const path of ["/__designplane/frame/landing/missing", "/__designplane/frame/Not%20A%20Frame"]) {
      const response = await get(path);
      expect(response, path).toMatchObject({ status: 404, type: "text/html; charset=utf-8" });
      expect(response.body).toContain('<a href="/__designplane/frame/landing/hero">landing/hero</a>');
    }
    expect((await get("/__designplane/frame/landing/%3Cscript%3E")).body).toContain("landing/&lt;script&gt;");
  });

  it("never serves the data directory", async () => {
    const { get, root, vite } = await project({ ...FRAMES, ".designplane/daemon.json": '{"token":"fake-token-on-disk"}' });
    expect(await get("/src/app.css?raw")).toMatchObject({ status: 200 });
    for (const path of [
      "/.designplane/daemon.json", "/.designplane/daemon.json?raw", "/.designplane/daemon.json?import&url", "/%2Edesignplane/daemon.json",
      `/@fs${normalizePath(root)}/.designplane/daemon.json`, `/@fs${normalizePath(root)}/.designplane/daemon.json?raw`,
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(404);
      expect(response.body, path).not.toContain("fake-token-on-disk");
    }
    await expect(loadModule(vite, join(root, ".designplane/daemon.json"))).rejects.toThrow(/does not serve/);
    expect(vite.config.server.fs.deny).toEqual([".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.designplane/**"]);
  });

  it("allows the frames directory where the allow list leaves it out", async () => {
    const narrowed = await project(FRAMES, {}, { allow: ["src/lib"] });
    expect(narrowed.vite.config.server.fs.allow).toContain(normalizePath(join(narrowed.root, "src/design")));
    const covered = await project(FRAMES, {}, { allow: ["src"] });
    expect(covered.vite.config.server.fs.allow).not.toContain(normalizePath(join(covered.root, "src/design")));
  });

  it("tells a page of the dev server where the daemon and the canvas are, never the token", async () => {
    const { get, connect, origin, logs } = await project(FRAMES);
    const response = await get("/__designplane/config", { "sec-fetch-site": "same-origin" });
    expect(response).toMatchObject({ status: 200, type: "application/json; charset=utf-8" });
    expect(JSON.parse(response.body)).toEqual({ daemonUrl: "http://127.0.0.1:4100", canvasUrl: "http://127.0.0.1:4100/" });
    expect(response.body).not.toContain("fake-token");
    const port = new URL(origin).port;
    expect(connect).toHaveBeenLastCalledWith({
      origins: [`http://127.0.0.1:${port}`, `http://[::1]:${port}`, `http://localhost:${port}`], devServerOrigin: origin, devServerBase: "/",
    });
    await get("/__designplane/config");
    expect(logs.filter((message) => message.includes("Designplane canvas: file:///shop/.designplane/open.html"))).toHaveLength(1);
  });

  it("tells the daemon the base path it serves from, so the daemon asks for a frame's module below it", async () => {
    const { get, connect, origin } = await project(FRAMES, {}, { base: "/app/" });
    expect(await get("/app/__designplane/config", { "sec-fetch-site": "same-origin" })).toMatchObject({ status: 200 });
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ devServerOrigin: origin, devServerBase: "/app/" }));
    // Outside the base there is no module: nothing sends a request for a frame's file on, as it does for its page.
    expect(await get("/src/design/landing/hero.frame.svelte")).toMatchObject({ status: 404, location: null });
  });

  it("refuses the config to a page of another site, and to another host name", async () => {
    const { get, connect } = await project(FRAMES);
    expect(await get("/__designplane/config", { "sec-fetch-site": "cross-site" })).toMatchObject({ status: 403 });
    expect(await get("/__designplane/config", { origin: "https://evil.example" })).toMatchObject({ status: 403 });
    expect(await get("/__designplane/config", { host: "rebound.example" })).toMatchObject({ status: 403 });
    expect(connect).not.toHaveBeenCalled();
  });

  it("says once how to start the canvas when the CLI is not installed", async () => {
    const { get, connect, logs } = await project(FRAMES);
    connect.mockRejectedValue(new CliMissingError());
    const first = await get("/__designplane/config");
    expect(first.status).toBe(503);
    expect(JSON.parse(first.body)).toEqual({ error: "Run `npx designplane dev` to start the Designplane canvas." });
    await get("/__designplane/config");
    expect(logs.filter((message) => message.includes("npx designplane dev"))).toHaveLength(1);
    // Frames are still served without a daemon.
    expect(await get("/__designplane/frames.json")).toMatchObject({ status: 200 });
  });
});
