import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetFilePaths, designplaneEventSchema, placesInfoSchema, WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX, type CheckResult, type PlacesInfo } from "@designplane/core";
import { addPlugin, checkPluginFolder, pluginsOfProject, switchPluginOff } from "@designplane/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { cleanUp, startTestDaemon, temporaryDirectory, temporaryProject } from "../test-support.js";
import { ProjectState } from "./routes.js";
import * as watchers from "./watcher.js";

const support = resolve(dirname(fileURLToPath(import.meta.url)), "../../../e2e/test/support");
const FRAME = { "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n" };
afterEach(cleanUp);

/** A project with the made-up brands, and a daemon that keeps its list of plugins in a folder of its own. */
async function start({ on = true } = {}) {
  const root = await temporaryProject(FRAME);
  await cp(join(support, "pebble-project/brand"), join(root, "brand"), { recursive: true });
  await cp(join(support, "pebble-project/assets.json"), join(root, "src/design/assets.json"));
  const home = await temporaryDirectory("plugins");
  const list = join(home, "designplane-plugins.json");
  const download = join(await temporaryDirectory("download"), "pebble");
  await cp(join(support, "pebble"), download, { recursive: true });
  const add = async () => addPlugin(await checkPluginFolder(download), root, list);
  if (on) await add();
  const { daemon } = await startTestDaemon({}, { projectRoot: root, projectsFile: join(home, "designplane-projects.json") });
  const get = async <Body>(path: string) => (await fetch(new URL(path, daemon.url), { headers: { authorization: `Bearer ${daemon.info.token}` } })).json() as Promise<Body>;
  const told: PlacesInfo[] = [];
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/events`, [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}${daemon.info.token}`]);
  socket.on("message", (data: Buffer) => {
    const event = designplaneEventSchema.parse(JSON.parse(data.toString("utf8")));
    if (event.type === "places.changed") told.push(event.places);
  });
  await new Promise((done, failed) => socket.once("open", done).once("error", failed));
  return {
    root, list, download, add, told, get,
    places: async () => placesInfoSchema.parse((await get<{ places: unknown }>("/places")).places),
    /** What the daemon says by itself after a change on disk. */
    async heard(change: () => Promise<unknown>): Promise<PlacesInfo> {
      told.length = 0;
      await change();
      await vi.waitFor(() => expect(told.length).toBeGreaterThan(0), { timeout: 8000 });
      return told.at(-1)!;
    },
  };
}
const revisions = ({ plugins, brands }: PlacesInfo) => [...plugins, ...brands].map(({ revision }) => revision);

describe("what the daemon says about places", () => {
  it("gives the plugins that are on, the brands and no problem", async () => {
    const { places } = await start();
    const now = await places();
    expect(now.plugins.map(({ plugin }) => plugin.name)).toEqual(["pebble"]);
    expect(now.brands.map(({ brand }) => brand.id)).toEqual(["tern", "wren"]);
    expect(now.problems).toEqual([]);
  });

  it("gives nothing without a plugin, and hears of one that is added and switched off", async () => {
    const { places, heard, add, root, list } = await start({ on: false });
    expect(await places()).toEqual({ plugins: [], brands: [], problems: [] });
    expect((await heard(add)).plugins).toHaveLength(1);
    expect(await heard(() => switchPluginOff("pebble", root, list))).toEqual({ plugins: [], brands: [], problems: [] });
  });

  it("announces a changed picture for its brand alone, and a changed assets.json", async () => {
    const { root, places, heard } = await start();
    const [plugin, tern, wren] = revisions(await places());
    const picture = join(root, "brand/sign.svg");
    const after = revisions(await heard(async () => writeFile(picture, `${await readFile(picture, "utf8")}\n<!-- new -->`)));
    expect(after[0]).toBe(plugin);
    expect(after[1]).not.toBe(tern);
    expect(after[2]).toBe(wren);
    const file = join(root, "src/design/assets.json");
    expect((await heard(async () => writeFile(file, (await readFile(file, "utf8")).replace('"Wren"', '"Robin"')))).brands[1]!.brand.name).toBe("Robin");
  });

  it("bases each brand revision on its picture digests", async () => {
    const { root, places } = await start();
    const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    for (const { brand, revision } of (await places()).brands) {
      const digests = await Promise.all(assetFilePaths(brand).map(async ({ path }) => hash(await readFile(join(root, path)))));
      expect(revision, brand.id).toBe(hash(JSON.stringify([JSON.stringify(brand), ...digests])).slice(0, 16));
    }
  });

  it("announces the first good snapshot after the initial read fails", async () => {
    const root = join(await temporaryDirectory("places"), "project");
    const publish = vi.fn();
    const state = new ProjectState({
      projectRoot: root, framesDirectory: "src/design", config: {}, version: "test",
      publish, screenshots: { capture: vi.fn(), close: vi.fn() }, pluginsFile: join(root, "plugins.json"),
    });
    await expect(state.refreshPlaces()).rejects.toThrow();
    await mkdir(root);
    const places = await state.refreshPlaces();
    await state.refreshPlaces();
    expect(publish.mock.calls).toEqual([[{ type: "places.changed", places }]]);
  });

  it("announces an assets.json edit when the recursive watcher misses it", async () => {
    const watch = vi.spyOn(watchers, "watchDirectory").mockReturnValueOnce({ close() {} });
    // A plugin registry event at startup could otherwise trigger the read that the recursive watcher missed.
    const folders = vi.spyOn(watchers.FolderSet.prototype, "set").mockImplementation(() => {});
    try {
      const { root, heard } = await start();
      const file = join(root, "src/design/assets.json");
      const changed = await heard(async () => writeFile(file, (await readFile(file, "utf8")).replace('"Wren"', '"Robin"')));
      expect(changed.brands[1]!.brand.name).toBe("Robin");
    } finally {
      folders.mockRestore();
      watch.mockRestore();
    }
  }, 10_000);

  it("announces a plugin that is added again, but not a change in its download", async () => {
    const { download, places, told, heard, add } = await start();
    const before = revisions(await places());
    await writeFile(join(download, "post.html"), (await readFile(join(download, "post.html"), "utf8")).replace("</body>", "<p>New</p></body>"));
    await new Promise((done) => setTimeout(done, 500));
    expect(told).toEqual([]);
    expect(revisions(await places())).toEqual(before);
    expect(revisions(await heard(add))[0]).not.toBe(before[0]);
  });

  it("names a missing plugin, a missing picture and a wrong assets.json, and still gives the frames", async () => {
    const { root, list, places, heard, get } = await start();
    await rm(join(root, "brand/sign.svg"));
    expect((await places()).problems).toEqual([{ plugin: null, message: expect.stringMatching(/tern: assets\.sign: .*sign\.svg.* is not there/) }]);
    const file = join(root, "src/design/assets.json");
    const wrong = await heard(async () => writeFile(file, (await readFile(file, "utf8")).replace("#1f5f78", "blue")));
    expect(wrong).toMatchObject({ brands: [], problems: [{ plugin: null, message: expect.stringContaining("brands[0].color") }] });
    expect((await get<CheckResult>("/check")).problems).toEqual([{ code: "assets_invalid", message: wrong.problems[0]!.message, filePath: "src/design/assets.json" }]);
    const [copy] = await pluginsOfProject(root, list);
    await rm(copy!.folder, { recursive: true });
    expect(await places()).toMatchObject({ plugins: [], problems: [{ plugin: "pebble" }, { plugin: null }] });
    expect((await get<{ frames: unknown[] }>("/frames")).frames).toHaveLength(1);
  });
});
