import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetUrlPath, innerAssetUrlPath, innerPlaceUrlPath, placeUrlPath, readPlaceUrl, type PlaceAddress } from "@designplane/core";
import { addPlugin, checkPluginFolder } from "@designplane/core/node";
import { build, createServer } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesignplanePlugin, placeModuleCode, type DevServerLink, type PluginInternals } from "./plugin.js";

const support = resolve(dirname(fileURLToPath(import.meta.url)), "../../e2e/test/support");
const INNER_RULE = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const card: PlaceAddress = { plugin: "pebble", place: "post", brand: "tern", asset: "card", theme: "light", size: "close" };

let cleanups: (() => Promise<unknown>)[] = [];
let folder: string;
let pebble: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "designplane-places-")));
  cleanups = [() => rm(folder, { recursive: true, force: true })];
  vi.stubEnv("DESIGNPLANE_PROJECTS_FILE", join(folder, "home/designplane-projects.json"));
  pebble = join(folder, "pebble");
  await cp(join(support, "pebble"), pebble, { recursive: true });
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.unstubAllEnvs();
});

interface Answer { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: string }

/** A project with the made-up brands, and its dev server behind a plain HTTP server. */
async function project(options: { base?: string; plugin?: boolean; internals?: PluginInternals; deny?: string[]; kitFiles?: boolean } = {}) {
  const root = join(folder, "project");
  await mkdir(join(root, "src/design/landing"), { recursive: true });
  await cp(join(support, "pebble-project/brand"), join(root, "brand"), { recursive: true });
  await cp(join(support, "pebble-project/assets.json"), join(root, "src/design/assets.json"));
  await writeFile(join(root, "src/design/landing/hero.frame.svelte"), "<h1>Hero</h1>\n");
  if (options.plugin !== false) await addPlugin(await checkPluginFolder(pebble), root);
  const viteRoot = options.kitFiles ? join(folder, "project-link") : root;
  if (options.kitFiles) await symlink(root, viteRoot, "dir");

  const current: { handle?: (request: IncomingMessage, response: ServerResponse) => void } = {};
  const http = createHttpServer((request, response) => current.handle!(request, response));
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => { http.close(done); http.closeAllConnections(); }));
  const link: DevServerLink = { connect: () => Promise.reject(new Error("no daemon in tests")), close: async () => undefined };
  const vite = await createServer({
    root: viteRoot, base: options.base ?? "/", configFile: false, appType: "custom", logLevel: "silent",
    publicDir: options.kitFiles ? "static" : undefined,
    server: { middlewareMode: true, ws: false, preTransformRequests: false, fs: {
      deny: options.deny, allow: options.kitFiles ? ["src", "src/lib", "src/routes", ".svelte-kit", "node_modules"].map((path) => join(root, path)) : undefined,
    } },
    plugins: [createDesignplanePlugin({}, { createLink: () => link, ...options.internals })],
  });
  cleanups.push(() => vite.close());
  current.handle = vite.middlewares;
  const get = (path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Answer> => new Promise((done, failed) => {
    httpRequest({ host: "127.0.0.1", port: (http.address() as AddressInfo).port, path, headers, method }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    }).on("error", failed).end();
  });
  return { root, vite, get };
}
const nonceOf = (answer: Answer) => /script-src 'nonce-([^']+)'/.exec(String(answer.headers["content-security-policy"]))?.[1];
const scriptsIn = (html: string) => html.match(/<script[^>]*>/g) ?? [];

describe("the address of a place", () => {
  it("names plugin, place, brand, asset, colours and size, and is read back", () => {
    expect(placeUrlPath(card)).toBe("/__designplane/place/pebble/post?brand=tern&asset=card&theme=light&size=close");
    expect(readPlaceUrl(placeUrlPath(card))).toEqual({ address: card, inner: false });
    expect(readPlaceUrl(`${innerPlaceUrlPath(card)}&iterbar=a#dp=b`)).toEqual({ address: card, inner: true });
    expect(readPlaceUrl("/__designplane/frame/landing/hero")).toBeNull();
  });

  it("is none with a part that is missing or cannot be", () => {
    const address = placeUrlPath(card);
    for (const wrong of [address.replace("light", "blue"), address.replace("close", "small"), address.replace("tern", "../x"), address.replace("post?", "post/more?"), address.replace("/post", ""), address.replace("brand=tern&", ""), address.replace("pebble", "%2e%2e")]) expect(readPlaceUrl(wrong), wrong).toMatchObject({ address: null });
  });
});

describe("a place on the dev server", () => {
  it("is an outer page with Designplane's script, and the plugin's page without any", async () => {
    const { get } = await project();
    const outer = await get(placeUrlPath(card));
    expect(outer.status).toBe(200);
    expect(outer.headers).toMatchObject({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(scriptsIn(outer.body)).toEqual([`<script type="module" nonce="${nonceOf(outer)}" src="/@id/virtual:designplane/place">`]);
    expect(outer.body).toContain(`<iframe sandbox="allow-same-origin" inert tabindex="-1" title="Pebble Post" data-page="${innerPlaceUrlPath(card).replaceAll("&", "&amp;")}"></iframe>`);
    expect(outer.body).toContain('style="height:560px"');
    expect(outer.body.indexOf("data-designplane-layer>")).toBeGreaterThan(outer.body.indexOf("</iframe>"));

    const inner = await get(innerPlaceUrlPath(card));
    expect(inner.status).toBe(200);
    expect(inner.headers).toMatchObject({ "content-security-policy": INNER_RULE, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(scriptsIn(inner.body)).toEqual([]);
    expect(inner.body).toContain('<html class="close light" data-shown="card" data-missing="" lang="en">');
    expect(inner.body).toContain('src="data:image/svg+xml;base64,');
  });

  it("has the plugin's note once, as text and hidden until its script finds no page around it", async () => {
    const file = join(pebble, "plugin.json");
    await writeFile(file, (await readFile(file, "utf8")).replace("Pebble does not exist.", "Pebble <b>does not</b> exist."));
    const { get } = await project();
    const note = '<p class="note" data-designplane-note hidden>Made up for tests. Pebble &lt;b&gt;does not&lt;/b&gt; exist.</p>';
    const { body } = await get(placeUrlPath(card));
    expect(body.split("Made up for tests")).toHaveLength(2);
    expect(body.indexOf(note)).toBeGreaterThan(body.indexOf("data-designplane-layer>"));
    const others = [innerPlaceUrlPath(card), placeUrlPath({ ...card, place: "nothing" }), assetUrlPath({ plugin: "pebble", asset: "card", brand: "tern", theme: "light" })];
    for (const path of others) expect((await get(path)).body, path).not.toContain("Made up for tests");
  });

  it("has a new one-time code in every answer, and never in the plugin's page", async () => {
    const { get } = await project();
    const answers = [await get(placeUrlPath(card)), await get(placeUrlPath(card)), await get(placeUrlPath({ ...card, place: "nothing" }))];
    const codes = answers.map(nonceOf);
    expect(new Set(codes).size).toBe(3);
    for (const code of codes) expect(code).toMatch(/^[\w-]{32}$/);
    const inner = await get(innerPlaceUrlPath(card));
    expect(JSON.stringify(inner)).not.toMatch(/nonce/);
  });

  it("gives the right page for each address", async () => {
    const { get, root } = await project();
    const inner = async (change: Partial<PlaceAddress>) => (await get(innerPlaceUrlPath({ ...card, ...change }))).body;
    const picture = async (file: string) => `src="data:image/svg+xml;base64,${(await readFile(join(root, "brand", file))).toString("base64")}"`;
    for (const theme of ["light", "dark"] as const) for (const size of ["whole", "close"] as const) {
      const html = await inner({ theme, size });
      expect(html).toContain(`class="${size === "close" ? "close" : "full"} ${theme}"`);
      expect(html).toContain(await picture(`card-${theme}.svg`));
      expect((await get(placeUrlPath({ ...card, theme, size }))).body).toContain(`style="height:${size === "close" ? 560 : 760}px"`);
    }
    const stands = await inner({ place: "notes", asset: "code-card" });
    expect(stands).toContain(`${await picture("code-card.svg")} data-asset="code-card"`);
    expect(stands).toContain("https://cove.example/tern-maps/tern");
    expect(await inner({ brand: "wren" })).toContain('data-missing="badge"');
  });

  it("follows a changed picture at once", async () => {
    const { get, root } = await project();
    const before = (await get(innerPlaceUrlPath(card))).body;
    await writeFile(join(root, "brand/card-light.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect((await get(innerPlaceUrlPath(card))).body).not.toBe(before);
  });

  it.each([
    ["brand/cove.svg", 200, "svg+xml"],
    ["static/card.png", 200, "png"],
    [".env.picture.svg", 403, ""],
    ["brand/outside.svg", 500, ""],
    [".git/card.svg", 500, ""],
  ])("uses the project and Vite's deny rules with SvelteKit's allow list (%s)", async (path, status, kind) => {
    const { get, root } = await project({ kitFiles: true });
    const picture = join(root, path);
    await mkdir(dirname(picture), { recursive: true });
    if (path === "brand/outside.svg") {
      const outside = join(folder, "outside.svg");
      await writeFile(outside, "<svg/>");
      await symlink(outside, picture);
    } else {
      await writeFile(picture, kind === "png" ? Buffer.from("\x89PNG\r\n\x1a\n", "latin1") : "<svg/>");
    }
    const file = join(root, "src/design/assets.json");
    const assets = JSON.parse(await readFile(file, "utf8")) as { brands: { assets: Record<string, unknown> }[] };
    assets.brands[0]!.assets = { card: path };
    await writeFile(file, JSON.stringify(assets));

    for (const address of [innerPlaceUrlPath(card), innerAssetUrlPath(card)]) {
      const answer = await get(address);
      expect(answer.status).toBe(status);
      if (kind) expect(answer.body).toContain(`data:image/${kind};base64,`);
      else expect(answer.body).not.toContain("data:image/");
    }
  });

  it.each(["default", "configured"])("enforces Vite's %s file policy in both picture routes", async (policy) => {
    const file = policy === "default" ? ".env.picture.svg" : "private/card.svg";
    const { get, root } = await project({ deny: policy === "configured" ? ["**/private/**"] : undefined });
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await rm(join(root, "brand/card-light.svg"));
    await writeFile(target, "<svg/>");
    await symlink(target, join(root, "brand/card-light.svg"));
    expect((await get(`/${file}`)).status).toBe(403);
    const results = await Promise.all([get(innerPlaceUrlPath(card)), get(innerAssetUrlPath(card))]);
    expect(results.map(({ status }) => status)).toEqual([403, 403]);
    for (const { body } of results) expect(body).not.toContain("data:image/");
  });

  it("says on a page of its own what is wrong, with both rules", async () => {
    const { get, root } = await project();
    const expectProblem = async (address: string, status: number, words: string) => {
      const outer = await get(address);
      expect(outer.status, words).toBe(status);
      expect(outer.body).toContain(words);
      expect(scriptsIn(outer.body)).toHaveLength(1);
      expect(outer.body).not.toContain("<iframe");
      expect(nonceOf(outer)).toBeDefined();
      const inner = await get(`${address}&inner=1`);
      expect(inner).toMatchObject({ status, headers: { "content-security-policy": INNER_RULE, "cache-control": "no-store" } });
      expect(inner.body).toContain(words);
      expect(scriptsIn(inner.body)).toEqual([]);
    };
    await expectProblem("/__designplane/place/pebble/post?theme=blue", 400, "names a plugin and a place");
    await expectProblem(placeUrlPath({ ...card, plugin: "gravel" }), 404, "No plugin named gravel is on");
    await expectProblem(placeUrlPath({ ...card, place: "nothing" }), 404, "has no place named nothing");
    await expectProblem(placeUrlPath({ ...card, brand: "robin" }), 404, "no brand named robin");
    await expectProblem(placeUrlPath({ ...card, place: "shelf" }), 404, "Pebble Shelf does not show card");
    await rm(join(root, "brand/card-light.svg"));
    await expectProblem(placeUrlPath(card), 500, "is not there");
    await writeFile(join(root, "src/design/assets.json"), '{"brands":"<b>"}');
    await expectProblem(placeUrlPath(card), 500, "assets.json: brands: ");
    await rm(join(root, "src/design/assets.json"));
    await expectProblem(placeUrlPath(card), 404, "There is no assets.json in src/design");
    expect((await get(placeUrlPath(card), {}, "POST")).status).toBe(405);
    // The dev server goes on.
    expect((await get("/__designplane/frames.json")).status).toBe(200);
  });

  it("shows no page of a copy that was changed to hold a script", async () => {
    const { get } = await project();
    const home = join(folder, "home/designplane-plugins");
    const { readdir } = await import("node:fs/promises");
    const [copy] = await readdir(home);
    await writeFile(join(home, copy!, "post.html"), "<html>\n<script>a()</script></html>");
    for (const address of [placeUrlPath(card), innerPlaceUrlPath(card)]) {
      const answer = await get(address);
      expect(answer.status).toBe(500);
      expect(answer.body).toContain("post.html, line 2: &lt;script&gt; may not stand in a page");
    }
  });

  it("gives the plugin's page only to a frame", async () => {
    const { get } = await project();
    expect((await get(innerPlaceUrlPath(card), { "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await get(innerPlaceUrlPath(card), { "sec-fetch-dest": "iframe" })).status).toBe(200);
  });

  it("is not there without the plugin, and a project cannot switch one on", async () => {
    const { get } = await project({ plugin: false });
    expect((await get(placeUrlPath(card))).status).toBe(404);
  });

  it.each(["post", "notes", "shelf"])("answers with an error for %s once it is taken out, and the others are the same", async (gone) => {
    const { get, root } = await project();
    const all = ["post", "notes", "shelf"].map((place) => ({ ...card, place, asset: place === "shelf" ? "badge" : "card" }));
    const before = await Promise.all(all.map((address) => get(innerPlaceUrlPath(address))));
    const file = join(pebble, "plugin.json");
    const json = JSON.parse(await readFile(file, "utf8")) as { places: { id: string }[] };
    await writeFile(file, JSON.stringify({ ...json, places: json.places.filter(({ id }) => id !== gone) }));
    await addPlugin(await checkPluginFolder(pebble), root);
    const after = await Promise.all(all.map((address) => get(innerPlaceUrlPath(address))));
    all.forEach(({ place }, index) => {
      if (place === gone) expect(after[index]!.status).toBe(404);
      else expect(after[index]!.body).toBe(before[index]!.body);
    });
  });

  it("shows the version that is asked for, in the place and by itself, and else the first", async () => {
    const { root, get } = await project();
    const file = join(root, "src/design/assets.json");
    const json = JSON.parse(await readFile(file, "utf8")) as { brands: { assets: Record<string, unknown> }[] };
    json.brands[0]!.assets["card"] = { versions: { First: "brand/card-light.svg", Second: "brand/code-card.svg" } };
    await writeFile(file, JSON.stringify(json));
    const picture = async (path: string) => (await readFile(join(root, path))).toString("base64");
    const first = await picture("brand/card-light.svg");
    const second = await picture("brand/code-card.svg");
    const place = async (versions?: Record<string, string>) => (await get(innerPlaceUrlPath({ ...card, ...(versions && { versions }) }))).body;
    expect(await place()).toContain(first);
    expect(await place({ card: "Second" })).toContain(second);
    expect(await place({ card: "Gone" })).toContain(first);
    const alone = async (versions: Record<string, string>) => (await get(innerAssetUrlPath({ plugin: "pebble", asset: "card", brand: "tern", theme: "dark", versions }))).body;
    expect(await alone({})).toContain(first);
    expect(await alone({ card: "Second" })).toContain(second);
  });

  it("works below a base, and sends an address without it on", async () => {
    const { get } = await project({ base: "/app/" });
    const outer = await get(`/app${placeUrlPath(card)}`);
    expect(outer.status).toBe(200);
    expect(outer.body).toContain('src="/app/@id/virtual:designplane/place"');
    expect(outer.body).toContain('data-page="/app/__designplane/place/pebble/post?');
    expect(nonceOf(outer)).toBeDefined();
    expect((await get(`/app${innerPlaceUrlPath(card)}`)).headers["content-security-policy"]).toBe(INNER_RULE);
    expect(await get(placeUrlPath(card))).toMatchObject({ status: 307, headers: { location: `/app${placeUrlPath(card)}` } });
  });

  it("leaves ordinary frames as they are", async () => {
    const { get } = await project();
    const frame = await get("/__designplane/frame/landing/hero");
    expect(frame.status).toBe(200);
    expect(frame.headers).not.toHaveProperty("content-security-policy");
    expect(frame.body).not.toMatch(/iframe|nonce/);
  });

  it("loads a script without Vite's own client", async () => {
    const { vite, get } = await project();
    expect(placeModuleCode("/a/place-page.js", "/app/")).toContain('startPlacePage({"configUrl":"/app/__designplane/config"})');
    const answer = await get("/@id/virtual:designplane/place");
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("startPlacePage");
    expect(answer.body).not.toMatch(/@vite\/client|import\.meta\.hot/);
    expect(vite.config.plugins.some(({ name }) => name === "designplane")).toBe(true);
  });

  it("is in no build", async () => {
    const root = join(folder, "built");
    await mkdir(root);
    await writeFile(join(root, "index.html"), '<!doctype html><script type="module" src="/main.js"></script>');
    await writeFile(join(root, "main.js"), 'import "@designplane/vite/client"; document.title = "a";');
    const result = await build({ root, configFile: false, logLevel: "silent", build: { write: false }, resolve: { alias: { "@designplane/vite/client": fileURLToPath(new URL("./client.ts", import.meta.url)) } }, plugins: [createDesignplanePlugin()] });
    const output = JSON.stringify([result].flat().map((each) => ("output" in each ? each.output.map((file) => (file.type === "chunk" ? file.code : file.source)) : [])));
    expect(output).toContain("document.title");
    expect(output).not.toMatch(/designplane|pebble|sandbox/i);
  });
});
